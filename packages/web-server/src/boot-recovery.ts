/**
 * Inline pre-boot recovery watchdog injected into `<head>` of served Web UI documents.
 *
 * When a cached or upgraded shell fails to load its entry JS bundles before `AppWebEntry`
 * mounts `#root`, standalone mobile PWAs (which have no browser address bar or reload button)
 * would otherwise stay trapped on an unresponsive solid `#151517`/`#ffffff` viewport.
 *
 * - Boot script load errors clear `codexhost-shell-v1` and `codexhost-assets-v1` and trigger
 *   at most one automatic reload per failed startup (cleared only once `#root` actually mounts).
 * - Repeated errors (or environments without `sessionStorage`) render a bilingual Reload overlay.
 * - Slow-startup timeouts render a non-destructive Reload overlay without interrupting in-flight
 *   downloads and remove it automatically once `#root` mounts.
 */
export const BOOT_RECOVERY_SCRIPT = `(() => {
  const getMobileSwitcher = () => {
    const mobile = globalThis.__codexhostMobileHostSwitcher;
    if (typeof mobile?.openHostSwitcher === "function") return mobile;
    const android = globalThis.__codexhostAndroidHostSwitcher;
    if (typeof android?.openHostSwitcher === "function") return android;
    return null;
  };
  // The Tauri desktop shell and Android/iOS mobile shells stay enabled here: their WebView
  // windows have no address bar or reload control, so a failed entry bundle strands them
  // like a PWA (and mobile shells expose Switch computer in the overlay). Other shells that
  // carry their own native recovery remain excluded.
  if (
    "dshDesktop" in globalThis ||
    "dshDesktopBoot" in globalThis ||
    (globalThis.__CODEXHOST_NATIVE_SHELL__ === true && getMobileSwitcher() === null)
  ) {
    return;
  }
  const RECOVERY_KEY = "codexhost.boot.recovery.v1";
  const BOOT_TIMEOUT_MS = 15000;
  const VISIBLE_GRACE_MS = 5000;
  const SHELL_CACHE_NAME = "codexhost-shell-v1";
  const ASSET_CACHE_NAME = "codexhost-assets-v1";
  const OVERLAY_ID = "codexhost-boot-recovery";
  let settled = false;
  let errorRecovering = false;
  let timer = null;
  let observer = null;

  const isBooted = () => {
    const root = document.getElementById("root");
    return Boolean(root && root.childElementCount > 0);
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cleanup = () => {
    if (settled) return;
    settled = true;
    clearTimer();
    window.removeEventListener("error", onError, true);
    window.removeEventListener("load", onLoad);
    document.removeEventListener("DOMContentLoaded", observeRoot);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    document.getElementById(OVERLAY_ID)?.remove();
    if (isBooted()) {
      try {
        sessionStorage.removeItem(RECOVERY_KEY);
      } catch {}
    }
  };

  const clearShellCache = () => {
    try {
      navigator.serviceWorker?.controller?.postMessage({ type: "codexhost/clear-shell-cache" });
    } catch {}
    const tasks = [];
    try {
      if (typeof caches !== "undefined" && typeof caches.delete === "function") {
        tasks.push(caches.delete(SHELL_CACHE_NAME).catch(() => false));
        tasks.push(caches.delete(ASSET_CACHE_NAME).catch(() => false));
      }
    } catch {}
    return Promise.race([
      Promise.all(tasks),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  };

  const tryAutoReload = () => {
    try {
      if (sessionStorage.getItem(RECOVERY_KEY) === "1") return false;
      sessionStorage.setItem(RECOVERY_KEY, "1");
      return true;
    } catch {
      return false;
    }
  };

  const showOverlay = (kind) => {
    if (settled || isBooted()) {
      cleanup();
      return;
    }
    const host = document.body || document.documentElement;
    if (!host) return;
    const zh = (navigator.language || "").toLowerCase().startsWith("zh");
    const headingText =
      kind === "timeout"
        ? zh
          ? "页面加载耗时较长"
          : "Taking longer than expected"
        : zh
          ? "页面加载未完成"
          : "Couldn\\u2019t finish loading";
    const messageText =
      kind === "timeout"
        ? zh
          ? "仍在等待启动脚本加载，如长时间无响应可点击重新加载。"
          : "Still waiting for startup scripts. Tap Reload if this stays stuck."
        : zh
          ? "启动脚本加载失败，可能是版本更新或网络波动所致。"
          : "Startup scripts failed to load after an update or network drop.";
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) {
      const h1 = existing.children[0]?.children?.[0];
      const p = existing.children[0]?.children?.[1];
      if (h1) h1.textContent = headingText;
      if (p) p.textContent = messageText;
      return;
    }
    const dark = document.documentElement?.dataset?.dsThemeSource
      ? Boolean(document.body?.hasAttribute("data-ds-dark-theme"))
      : typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
    const overlay = document.createElement("div");
    overlay.id = OVERLAY_ID;
    overlay.setAttribute("role", "alert");
    // Keep Windows window controls clickable above the recovery overlay.
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:2147483635;display:grid;place-items:center;padding:24px;" +
      "background:" +
      (dark ? "#151517" : "#ffffff") +
      ";color:" +
      (dark ? "#f2f2f5" : "#151517") +
      ";" +
      'font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-align:center;';
    const card = document.createElement("div");
    card.style.cssText = "width:min(360px,calc(100vw - 48px));";
    const heading = document.createElement("h1");
    heading.style.cssText = "margin:0 0 8px;font-size:18px;font-weight:600;";
    heading.textContent = headingText;
    const message = document.createElement("p");
    message.style.cssText =
      "margin:0 0 20px;font-size:14px;color:" + (dark ? "#9a9aa3" : "#6b6b72") + ";";
    message.textContent = messageText;
    const button = document.createElement("button");
    button.type = "button";
    button.style.cssText =
      "padding:10px 20px;border:0;border-radius:10px;font:inherit;font-weight:600;cursor:pointer;" +
      "background:" +
      (dark ? "#f2f2f5" : "#151517") +
      ";color:" +
      (dark ? "#151517" : "#ffffff") +
      ";";
    button.textContent = zh ? "重新加载" : "Reload";
    button.addEventListener("click", () => {
      button.disabled = true;
      clearShellCache().finally(() => {
        location.reload();
      });
    });
    const mobileSwitcher = getMobileSwitcher();
    if (mobileSwitcher) {
      const switchButton = document.createElement("button");
      switchButton.type = "button";
      switchButton.setAttribute("data-boot-recovery-action", "switch-host");
      switchButton.style.cssText =
        "margin-left:10px;padding:10px 20px;border:1px solid " +
        (dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)") +
        ";border-radius:10px;font:inherit;font-weight:500;cursor:pointer;background:transparent;color:inherit;";
      switchButton.textContent = zh ? "切换电脑" : "Switch computer";
      switchButton.addEventListener("click", () => {
        try {
          mobileSwitcher.openHostSwitcher();
        } catch {}
      });
      card.append(heading, message, button, switchButton);
    } else {
      card.append(heading, message, button);
    }
    overlay.append(card);
    host.append(overlay);
  };

  const scheduleOverlay = (kind) => {
    if (document.body) {
      showOverlay(kind);
    } else {
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          showOverlay(kind);
        },
        { once: true },
      );
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        showOverlay(kind);
      }, 1000);
    }
  };

  const triggerErrorRecovery = () => {
    if (settled || errorRecovering || isBooted()) {
      if (isBooted()) cleanup();
      return;
    }
    errorRecovering = true;
    clearTimer();
    if (tryAutoReload()) {
      clearShellCache().finally(() => {
        if (!settled && !isBooted()) location.reload();
      });
      return;
    }
    void clearShellCache();
    scheduleOverlay("error");
  };

  const isBootScript = (target) => {
    if (!target || target.tagName !== "SCRIPT") return false;
    const raw = target.getAttribute?.("src") || target.src;
    if (!raw) return false;
    if (
      target.getAttribute?.("data-codexhost-boot-script") === "1" ||
      target.dataset?.codexhostBootScript === "1"
    ) {
      return true;
    }
    try {
      const url = new URL(raw, document.baseURI || location.href);
      if (url.origin !== location.origin) return false;
      return url.pathname.includes("/assets/") || url.pathname.includes("/plugins/");
    } catch {
      return false;
    }
  };

  const onError = (event) => {
    if (settled || isBooted()) {
      if (isBooted()) cleanup();
      return;
    }
    if (!isBootScript(event?.target)) return;
    triggerErrorRecovery();
  };

  const onLoad = () => {
    if (isBooted()) cleanup();
  };

  const onVisibilityChange = () => {
    if (settled || errorRecovering) return;
    if (isBooted()) {
      cleanup();
      return;
    }
    if (document.visibilityState !== "hidden" && timer === null) {
      timer = setTimeout(onTimeout, VISIBLE_GRACE_MS);
    }
  };

  const onTimeout = () => {
    timer = null;
    if (settled || errorRecovering || isBooted()) {
      if (isBooted()) cleanup();
      return;
    }
    if (document.visibilityState === "hidden") return;
    scheduleOverlay("timeout");
  };

  const observeRoot = () => {
    if (settled) return;
    if (isBooted()) {
      cleanup();
      return;
    }
    const root = document.getElementById("root");
    if (!root || typeof MutationObserver !== "function" || observer) return;
    observer = new MutationObserver(() => {
      if (isBooted()) cleanup();
    });
    observer.observe(root, { childList: true });
  };

  window.addEventListener("error", onError, true);
  window.addEventListener("load", onLoad);
  document.addEventListener("visibilitychange", onVisibilityChange);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", observeRoot, { once: true });
  } else {
    observeRoot();
  }
  timer = setTimeout(onTimeout, BOOT_TIMEOUT_MS);
})();`;
