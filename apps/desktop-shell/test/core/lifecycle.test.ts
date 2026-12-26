import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HibernateTimer,
  activeHibernateBlockerNames,
  applyPreHibernateRoute,
  emptyHibernateBlockers,
  evaluateNotificationTakeoverPrecheck,
  extractSafePreHibernateRoute,
  sanitizeRouteHash,
} from "../../src/main/core/hibernate.js";
import { CRASH_LOOP_ERROR_MESSAGE, WebContentRecovery } from "../../src/main/core/recovery.js";
import {
  normalizeDiagnosticInput,
  recordStartupDiagnostic,
  sanitizeDiagnosticText,
  sanitizeDiagnosticUrl,
  startupLogPath,
} from "../../src/main/core/startup-log.js";
import {
  WindowVisibilityTracker,
  computeWindowFocused,
  computeWindowHidden,
} from "../../src/main/core/visibility.js";
import {
  WINDOW_STATE_VERSION,
  WindowStateStore,
  getValidBounds,
  migrateLegacyPhysicalBounds,
  restoreWindowPosition,
} from "../../src/main/core/window-state.js";
import { ZoomController, persistZoomPercent, snapZoomPercent } from "../../src/main/core/zoom.js";
import {
  RECOVERY_WINDOW_MS,
  SHELL_WINDOW_STATE_FILE,
  SHELL_ZOOM_FILE,
  ZOOM_LADDER,
} from "../../src/shared/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-life-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("zoom controller & atomic persistence", () => {
  it("steps across all 11 ZOOM_LADDER presets, tracks revision, and persists with 0o600", () => {
    const dir = makeTempDir();
    const ctrl = ZoomController.load(dir);
    expect(ctrl.getPercent()).toBe(100);
    expect(ctrl.getState().ladder).toEqual(ZOOM_LADDER);

    const nextUp = ctrl.resolveStep(1);
    expect(nextUp).toBe(110);
    expect(ctrl.commit(nextUp)).toEqual({
      state: { percent: 110, ladder: ZOOM_LADDER, revision: 1 },
      changed: true,
    });
    expect(ctrl.commit(110).changed).toBe(false);
    expect(() => ctrl.resolveStep(2)).toThrow();
    expect(() => ctrl.resolveSet(120)).toThrow();

    expect(snapZoomPercent(120)).toBe(125);
    expect(snapZoomPercent(95)).toBe(100);
    expect(snapZoomPercent(999)).toBe(100);

    const saved = persistZoomPercent(dir, 150);
    expect(saved).toBe(path.join(dir, SHELL_ZOOM_FILE));
    if (process.platform !== "win32") {
      expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    }
    expect(ZoomController.load(dir).getPercent()).toBe(150);
  });
});

describe("window-state debounce & multi-display restoration", () => {
  it("validates bounds and relocates windows off disconnected displays", () => {
    const main = { x: 0, y: 40, width: 1920, height: 1040 };
    const secondary = { x: -1920, y: 0, width: 1920, height: 1040 };
    const bounds = { x: -2000, y: 80, width: 1200, height: 800 };

    expect(restoreWindowPosition(bounds, [main, secondary])).toEqual({ x: -2000, y: 80 });
    expect(restoreWindowPosition(bounds, [main])).toEqual({ x: 0, y: 40 });
    expect(restoreWindowPosition(bounds, [])).toBeNull();

    expect(
      getValidBounds({
        x: 10,
        y: 20,
        width: 100,
        height: 800,
        maximized: false,
        fullscreen: false,
      }),
    ).toBeNull();
    expect(
      getValidBounds({
        x: 500_000,
        y: 20,
        width: 1000,
        height: 800,
        maximized: false,
        fullscreen: false,
      }),
    ).toBeNull();
  });

  it("debounces rapid updates at 300ms and persists atomically", () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const store = WindowStateStore.load(dir, 300);

    store.queue({ x: 10, y: 20, width: 1000, height: 700, maximized: false, fullscreen: false });
    vi.advanceTimersByTime(150);
    store.queue({ x: 50, y: 60, width: 1200, height: 800, maximized: true, fullscreen: false });
    vi.advanceTimersByTime(299);
    expect(WindowStateStore.load(dir).getState().x).toBeUndefined();

    vi.advanceTimersByTime(1);
    const persistedJson = JSON.parse(
      fs.readFileSync(path.join(dir, SHELL_WINDOW_STATE_FILE), "utf8"),
    ) as Record<string, unknown>;
    expect(persistedJson.version).toBe(WINDOW_STATE_VERSION);
    expect(WindowStateStore.load(dir).getState()).toEqual({
      x: 50,
      y: 60,
      width: 1200,
      height: 800,
      maximized: true,
      fullscreen: false,
    });
  });

  it("migrates legacy unversioned Tauri physical-pixel bounds on HiDPI displays and supports deferred window mode", () => {
    const dir = makeTempDir();
    // Legacy Tauri file without `version`, saved on a 2x Retina display
    fs.writeFileSync(
      path.join(dir, SHELL_WINDOW_STATE_FILE),
      JSON.stringify({
        x: 200,
        y: 160,
        width: 2400,
        height: 1600,
        maximized: true,
        fullscreen: false,
      }),
    );

    const store = WindowStateStore.load(dir);
    // Flushing before restore() (e.g. first --tray launch & quit) must NOT stamp unconverted
    // physical pixels with version: 2, preserving migration for the first real window open.
    store.flush();
    const beforeRestoreJson = JSON.parse(
      fs.readFileSync(path.join(dir, SHELL_WINDOW_STATE_FILE), "utf8"),
    ) as Record<string, unknown>;
    expect(beforeRestoreJson.version).toBeUndefined();
    expect(beforeRestoreJson.width).toBe(2400);

    const workArea = { x: 0, y: 25, width: 1440, height: 875 };
    const adapter = {
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getBounds: () => ({ x: 100, y: 80, width: 1200, height: 800 }),
      setPosition: vi.fn(),
      setSize: vi.fn(),
      maximize: vi.fn(),
      setFullScreen: vi.fn(),
    };

    const mode = store.restore(adapter, [workArea], {
      primaryScaleFactor: 2,
      deferWindowMode: true,
    });
    expect(adapter.setPosition).toHaveBeenCalledWith(100, 80);
    expect(adapter.setSize).toHaveBeenCalledWith(1200, 800);
    // Deferred mode must not call maximize/setFullScreen during hidden window creation
    expect(adapter.maximize).not.toHaveBeenCalled();
    expect(adapter.setFullScreen).not.toHaveBeenCalled();
    expect(mode).toEqual({ maximized: true, fullscreen: false });

    // Flushing upgrades the file on disk to version: 2 with logical DIP coordinates
    store.flush();
    const upgraded = JSON.parse(
      fs.readFileSync(path.join(dir, SHELL_WINDOW_STATE_FILE), "utf8"),
    ) as Record<string, unknown>;
    expect(upgraded).toEqual({
      version: WINDOW_STATE_VERSION,
      x: 100,
      y: 80,
      width: 1200,
      height: 800,
      maximized: true,
      fullscreen: false,
    });

    // Oversized legacy bounds are clamped into the active work area
    expect(
      migrateLegacyPhysicalBounds({ x: 3000, y: 2000, width: 3200, height: 2200 }, 2, [workArea]),
    ).toEqual({
      x: 0,
      y: 25,
      width: 1440,
      height: 875,
    });
  });
});

describe("visibility tracker, hibernate timer, and crash-loop recovery", () => {
  it("merges visible/minimized/occluded with focus state and drops stale reconcile generations", () => {
    expect(computeWindowHidden(true, false, false)).toBe(false);
    expect(computeWindowHidden(true, false, true)).toBe(true);
    expect(computeWindowHidden(true, true, false)).toBe(true);
    expect(computeWindowHidden(false, false, false)).toBe(true);
    expect(computeWindowFocused(false, true)).toBe(true);
    expect(computeWindowFocused(false, false)).toBe(false);
    expect(computeWindowFocused(true, true)).toBe(false);

    const tracker = new WindowVisibilityTracker(false);
    expect(tracker.getState()).toEqual({ hidden: false, focused: true, revision: 0 });
    expect(tracker.update(false, false)).toEqual({ hidden: false, focused: false, revision: 1 });
    expect(tracker.update(false, false)).toBeNull();

    const oldGen = tracker.beginReconcile();
    const currentGen = tracker.beginReconcile();
    expect(tracker.applyReconciled(oldGen, true, false)).toBeNull();
    expect(tracker.applyReconciled(currentGen, true, true)).toEqual({
      hidden: true,
      focused: false,
      revision: 2,
    });
    expect(tracker.setExplicit(false, false)).toEqual({
      hidden: false,
      focused: false,
      revision: 3,
    });
    expect(tracker.setExplicit(false)).toEqual({
      hidden: false,
      focused: true,
      revision: 4,
    });
  });

  it("retries hibernation when memoryDraft or other blockers are active and destroys when clear", () => {
    const timer = new HibernateTimer(5 * 60 * 1000);
    const oldGen = timer.arm();
    const curGen = timer.arm();

    expect(timer.evaluateExpire(oldGen, { kind: "web" }, emptyHibernateBlockers()).action).toBe(
      "cancel",
    );

    for (const blocker of [
      { memoryDraft: true },
      { mediaActivity: true },
      { downloads: true },
      { notifications: true },
      { preview: true },
      { sessionWindow: true },
      { sidebar: true },
      { remote: true },
    ]) {
      const res = timer.evaluateExpire(curGen, { kind: "web" }, emptyHibernateBlockers(blocker));
      expect(res.action).toBe("retry");
      expect(res.nextPage).toEqual({ kind: "web" });
    }

    const destroyed = timer.evaluateExpire(curGen, { kind: "web" }, emptyHibernateBlockers());
    expect(destroyed.action).toBe("destroy");
    expect(destroyed.nextPage).toEqual({ kind: "hibernated" });
  });

  it("extracts and reapplies safe same-origin pre-hibernate routes while stripping sensitive params", () => {
    const homeLogin = "http://127.0.0.1:4400/?token=home-secret";

    // Same-origin business routes preserve path/query/hash and strip token/access_token.
    expect(
      extractSafePreHibernateRoute(
        "http://127.0.0.1:4400/threads/abc?tab=diff&token=leak&ACCESS_TOKEN=leak2#bottom",
        homeLogin,
      ),
    ).toBe("/threads/abc?tab=diff#bottom");
    expect(extractSafePreHibernateRoute("http://127.0.0.1:4400/groups/xyz", homeLogin)).toBe(
      "/groups/xyz",
    );
    expect(
      extractSafePreHibernateRoute(
        "http://127.0.0.1:4400/?session=s1&token=leak#sidechat=sc1",
        homeLogin,
      ),
    ).toBe("/?session=s1#sidechat=sc1");
    expect(
      extractSafePreHibernateRoute(
        "http://127.0.0.1:4400/index.html?room=r1#token=leak&panel=1",
        homeLogin,
      ),
    ).toBe("/?room=r1#panel=1");
    expect(sanitizeRouteHash("#/settings?token=secret&tab=2")).toBe("#/settings?tab=2");
    expect(sanitizeRouteHash("#/settings?token=secret")).toBe("#/settings");
    expect(sanitizeRouteHash("#/settings?ACCESS_TOKEN=secret&tab=3")).toBe("#/settings?tab=3");
    expect(
      extractSafePreHibernateRoute(
        "http://127.0.0.1:4400/#/settings?token=secret&tab=2",
        homeLogin,
      ),
    ).toBe("/#/settings?tab=2");
    expect(
      extractSafePreHibernateRoute("http://127.0.0.1:4400/#/settings?token=secret", homeLogin),
    ).toBe("/#/settings");

    // Default root / index.html without business state returns null.
    expect(extractSafePreHibernateRoute("http://127.0.0.1:4400/", homeLogin)).toBeNull();
    expect(
      extractSafePreHibernateRoute("http://127.0.0.1:4400/?token=home-secret", homeLogin),
    ).toBeNull();
    expect(
      extractSafePreHibernateRoute("http://127.0.0.1:4400/index.html?access_token=abc", homeLogin),
    ).toBeNull();

    // Cross-origin, embedded, API, preview media, traversal, well-known, and malformed URLs return null.
    for (const unsafe of [
      null,
      "",
      "about:blank",
      "codexhost-app://localhost/loading.html",
      "https://remote-peer.example.com/threads/abc",
      "http://127.0.0.1:4401/threads/abc",
      "http://127.0.0.1:4400/api",
      "http://127.0.0.1:4400/api/file?path=/tmp/a.png",
      "http://127.0.0.1:4400/.well-known/openid-configuration",
      "http://127.0.0.1:4400/threads/../secret",
      "http://127.0.0.1:4400/%2e%2e/etc/passwd",
      "http://127.0.0.1:4400/javascript:alert(1)",
      "http://127.0.0.1:4400/#javascript:alert(1)",
      "http://127.0.0.1:4400/assets/app.js",
      "http://127.0.0.1:4400/sw.js",
      "http://127.0.0.1:4400/role-avatars/a.png",
      "http://127.0.0.1:4400/photo.png",
      `http://127.0.0.1:4400/threads/${"a".repeat(2100)}`,
    ]) {
      expect(extractSafePreHibernateRoute(unsafe, homeLogin), String(unsafe)).toBeNull();
    }

    // Reapplying preserves homeLogin token and rejects unsafe routes.
    expect(applyPreHibernateRoute(homeLogin, "/threads/abc?tab=1#top")).toBe(
      "http://127.0.0.1:4400/threads/abc?tab=1&token=home-secret#top",
    );
    expect(applyPreHibernateRoute(homeLogin, "/?session=s1&token=evil")).toBe(
      "http://127.0.0.1:4400/?session=s1&token=home-secret",
    );
    expect(applyPreHibernateRoute(homeLogin, "/#/settings?token=evil&tab=2")).toBe(
      "http://127.0.0.1:4400/?token=home-secret#/settings?tab=2",
    );
    expect(applyPreHibernateRoute(homeLogin, "//evil.example.com/phish")).toBe(homeLogin);
    expect(applyPreHibernateRoute(homeLogin, "/api/file?x=1")).toBe(homeLogin);
    expect(applyPreHibernateRoute(homeLogin, "/.well-known/security.txt")).toBe(homeLogin);
    expect(applyPreHibernateRoute(homeLogin, "/threads/../secret")).toBe(homeLogin);
    expect(applyPreHibernateRoute(homeLogin, "/#javascript:alert(1)")).toBe(homeLogin);

    expect(
      activeHibernateBlockerNames(
        emptyHibernateBlockers({ notifications: true, mediaActivity: true, remote: true }),
      ),
    ).toEqual(["notifications", "mediaActivity", "remote"]);
    expect(
      evaluateNotificationTakeoverPrecheck({ kind: "web" }, emptyHibernateBlockers(), true),
    ).toBe("takeover");
    expect(
      evaluateNotificationTakeoverPrecheck(
        { kind: "web" },
        emptyHibernateBlockers({ downloads: true }),
        true,
      ),
    ).toBe("retry");
    expect(
      evaluateNotificationTakeoverPrecheck(
        { kind: "web" },
        emptyHibernateBlockers({ mediaActivity: true }),
        true,
      ),
    ).toBe("retry");
    expect(
      evaluateNotificationTakeoverPrecheck(
        { kind: "web" },
        emptyHibernateBlockers({ visible: true }),
        true,
      ),
    ).toBe("cancel");
  });

  it("enforces 60s / 3-reload circuit breaker and ignores hibernated/dormant pages", () => {
    const recovery = new WebContentRecovery();
    const login = "http://127.0.0.1:4400/?token=secret";
    const liveUrl = "http://127.0.0.1:4400/?session=abc";
    const start = 10_000;

    // Hibernated & dormant pages never consume budget
    for (let i = 0; i < 5; i += 1) {
      expect(
        recovery.decide({ kind: "hibernated" }, login, null, liveUrl, start + i * 1000),
      ).toEqual({ type: "ignore" });
      expect(recovery.decide({ kind: "dormant" }, login, null, liveUrl, start + i * 1000)).toEqual({
        type: "ignore",
      });
    }

    for (let i = 0; i < 3; i += 1) {
      expect(recovery.decide({ kind: "web" }, login, null, liveUrl, start + i * 1000)).toEqual({
        type: "reload_current_web",
      });
    }

    // 4th crash within 60s trips the circuit breaker
    expect(recovery.decide({ kind: "web" }, login, null, liveUrl, start + 10_000)).toEqual({
      type: "trip_circuit_breaker",
      message: CRASH_LOOP_ERROR_MESSAGE,
    });
    expect(recovery.isTripped()).toBe(true);
    // Subsequent crashes while tripped are ignored
    expect(
      recovery.decide(
        { kind: "loading", status: "error", message: CRASH_LOOP_ERROR_MESSAGE },
        login,
        null,
        null,
        start + 11_000,
      ),
    ).toEqual({ type: "ignore" });

    // Window expiry after clearTripped restores auto-recovery
    recovery.clearTripped();
    expect(
      recovery.decide({ kind: "web" }, login, null, liveUrl, start + RECOVERY_WINDOW_MS + 5_000),
    ).toEqual({ type: "reload_current_web" });

    // Manual reset clears breaker immediately
    recovery.reset();
    expect(recovery.isTripped()).toBe(false);
  });

  it("sanitizes and writes startup diagnostics to 0o600 JSONL log", () => {
    const dir = makeTempDir();
    expect(sanitizeDiagnosticUrl("http://127.0.0.1:4400/?token=secret")).toBe(
      "http://127.0.0.1:4400",
    );
    expect(sanitizeDiagnosticUrl("file:///etc/passwd")).toBe("file://<redacted>");
    expect(sanitizeDiagnosticText("Authorization: Bearer abc123")).toBe("[redacted]");

    const input = normalizeDiagnosticInput({
      kind: "error",
      page: "http://127.0.0.1:4400/?token=secret",
      source: "http://127.0.0.1:4400/app.js?token=secret",
      message: "Uncaught boom",
      stack: "Error: boom at http://127.0.0.1:4400/app.js?token=secret:1:2",
      line: 1,
      column: 2,
    });
    recordStartupDiagnostic(dir, input, 9999);

    const logFile = startupLogPath(dir, 9999);
    if (process.platform !== "win32") {
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    }
    const entry = JSON.parse(fs.readFileSync(logFile, "utf8").trim()) as Record<string, unknown>;
    expect(entry.page).toBe("http://127.0.0.1:4400");
    expect(entry.source).toBe("http://127.0.0.1:4400");
    expect(String(entry.stack)).not.toContain("secret");
  });
});
