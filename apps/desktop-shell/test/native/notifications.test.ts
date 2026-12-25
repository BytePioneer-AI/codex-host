import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  NotificationClickPayload,
  NotificationPermissionState,
} from "../../src/shared/contracts.js";
import {
  createMacosBridge,
  createOcclusionBridge,
  loadMacosBridge,
  macosBridgeCandidates,
  normalizeNativePermission,
  type MacosBridgeBinding,
} from "../../src/main/native/macos-bridge.js";
import {
  NOTIFICATIONS_FILE,
  NotificationState,
  WINDOWS_APP_USER_MODEL_ID,
  createElectronNotificationPlatform,
  createMacosNotificationPlatform,
  createNotificationController,
  loadNotificationRecord,
  persistNotificationRecord,
  sanitizeNotificationPayload,
  type NotificationPlatform,
  type SanitizedNotification,
} from "../../src/main/native/notifications.js";

describe("NotificationState", () => {
  it("gates banners and badges by enabled state and mode", () => {
    const state = new NotificationState({ enabled: false, mode: "banner" });
    expect(state.bannerEnabled).toBe(false);
    expect(state.badgeEnabled).toBe(false);
    state.setEnabled(true);
    expect([state.bannerEnabled, state.badgeEnabled]).toEqual([true, false]);
    state.setMode("badge");
    expect([state.bannerEnabled, state.badgeEnabled]).toEqual([false, true]);
    state.setMode("both");
    expect([state.bannerEnabled, state.badgeEnabled]).toEqual([true, true]);
  });

  it("tracks badge counts only while the badge is active", () => {
    const state = new NotificationState({ enabled: true, mode: "both" });
    expect(state.setBadgeCount(150)).toBe(150);
    expect(state.setBadgeCount(-3)).toBe(0);
    expect(state.setBadgeCount(Number.NaN)).toBe(0);
    state.setBadgeCount(4);
    state.setMode("banner");
    expect(state.effectiveBadgeCount).toBe(0);
    state.setMode("both");
    expect(state.effectiveBadgeCount).toBe(0);
    state.setBadgeCount(2);
    state.setEnabled(false);
    expect(state.effectiveBadgeCount).toBe(0);
  });

  it("rate limits to 10 banners per 5s and drops same-tag repeats within 1s", () => {
    const state = new NotificationState({ enabled: true, mode: "banner" });
    expect(state.tryAcquireSendSlot(0, "t")).toBe(true);
    expect(state.tryAcquireSendSlot(500, "t")).toBe(false);
    expect(state.tryAcquireSendSlot(1_000, "t")).toBe(true);
    for (let index = 0; index < 8; index += 1)
      expect(state.tryAcquireSendSlot(1_100 + index)).toBe(true);
    expect(state.tryAcquireSendSlot(1_200)).toBe(false);
    expect(state.tryAcquireSendSlot(5_000)).toBe(true);

    const disabled = new NotificationState({ enabled: true, mode: "badge" });
    expect(disabled.tryAcquireSendSlot(0)).toBe(false);
  });

  it("sanitizes payloads", () => {
    expect(sanitizeNotificationPayload({ title: "  ", body: "" })).toBeNull();
    expect(
      sanitizeNotificationPayload({
        title: ` ${"t".repeat(300)} `,
        body: "b",
        tag: " ",
        sessionId: "s1",
      }),
    ).toEqual({ title: "t".repeat(200), body: "b", tag: null, sessionId: "s1", roomId: null });
  });
});

describe("notification persistence", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-notif-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("persists atomically with 0600 and tolerates legacy or corrupt records", async () => {
    expect(loadNotificationRecord(dir)).toEqual({ enabled: false, mode: "banner" });
    const saved = await persistNotificationRecord(dir, { enabled: true, mode: "both" });
    expect(saved).toBe(path.join(dir, NOTIFICATIONS_FILE));
    if (process.platform !== "win32") expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(loadNotificationRecord(dir)).toEqual({ enabled: true, mode: "both" });

    writeFileSync(saved, '{"enabled":true}');
    expect(loadNotificationRecord(dir)).toEqual({ enabled: true, mode: "banner" });
    writeFileSync(saved, '{"enabled":true,"mode":"future-mode"}');
    expect(loadNotificationRecord(dir)).toEqual({ enabled: true, mode: "banner" });
    writeFileSync(saved, "{corrupt");
    expect(loadNotificationRecord(dir)).toEqual({ enabled: false, mode: "banner" });
  });
});

function fakePlatform(permission: NotificationPermissionState = "granted") {
  const shown: SanitizedNotification[] = [];
  let clickHandler: ((payload: NotificationClickPayload) => void) | null = null;
  const platform: NotificationPlatform = {
    badgeSupported: true,
    settingsUrl: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
    prepare: vi.fn(),
    getPermission: vi.fn(async () => permission),
    requestPermission: vi.fn(async () => permission),
    show: vi.fn(async (notification) => {
      shown.push(notification);
    }),
    installClickHandler: (handler) => {
      clickHandler = handler;
    },
    dispose: vi.fn(),
  };
  return {
    platform,
    shown,
    click: (payload: unknown) => clickHandler?.(payload as NotificationClickPayload),
  };
}

describe("notification controller", () => {
  let dir: string;
  let controllers: Array<{ whenPersisted(): Promise<void> }>;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-notif-ctl-"));
    controllers = [];
  });
  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.whenPersisted()));
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (permission: NotificationPermissionState = "granted") => {
    const fake = fakePlatform(permission);
    const badges: number[] = [];
    const activations: unknown[] = [];
    const emitted: unknown[] = [];
    const opened: string[] = [];
    let clock = 10_000;
    const controller = createNotificationController(
      {
        dataDir: dir,
        activateMainWindow: (action) => activations.push(action),
        emitToMainRenderer: (channel, payload) => emitted.push({ channel, payload }),
      },
      {
        platform: fake.platform,
        applyBadge: (count) => badges.push(count),
        openExternal: async (url) => {
          opened.push(url);
        },
        now: () => (clock += 2_000),
      },
    );
    controllers.push(controller);
    return { controller, fake, badges, activations, emitted, opened };
  };

  it("reports real permission and persists enabled/mode across restarts", async () => {
    const { controller } = create("prompt");
    expect(await controller.getState()).toEqual({
      enabled: false,
      permission: "prompt",
      mode: "banner",
      badgeSupported: true,
    });
    await controller.setEnabled(true);
    expect(await controller.setMode("bogus" as never)).toBe("banner");
    expect(await controller.setMode("both")).toBe("both");
    await controller.whenPersisted();
    expect(JSON.parse(readFileSync(path.join(dir, NOTIFICATIONS_FILE), "utf8"))).toEqual({
      enabled: true,
      mode: "both",
    });
    const restarted = create("denied").controller;
    expect(await restarted.getState()).toMatchObject({
      enabled: true,
      mode: "both",
      permission: "denied",
    });
  });

  it("falls back to unsupported when the permission query fails", async () => {
    const { controller, fake } = create();
    vi.mocked(fake.platform.getPermission).mockRejectedValueOnce(new Error("boom"));
    expect((await controller.getState()).permission).toBe("unsupported");
  });

  it("sends banners only when enabled, granted and in a banner mode", async () => {
    const denied = create("denied");
    await denied.controller.setEnabled(true);
    expect(await denied.controller.send({ title: "Done", body: "x" })).toBe(false);

    const { controller, fake } = create();
    expect(await controller.send({ title: "Done", body: "x" })).toBe(false);
    await controller.setEnabled(true);
    expect(await controller.send({ title: "Done", body: "x", sessionId: "s1", tag: "t" })).toBe(
      true,
    );
    expect(fake.shown).toEqual([
      { title: "Done", body: "x", tag: "t", sessionId: "s1", roomId: null },
    ]);
    await controller.setMode("badge");
    expect(await controller.send({ title: "Done", body: "y" })).toBe(false);
  });

  it("previews the badge for test notifications in badge mode", async () => {
    const { controller, fake, badges } = create();
    await controller.setEnabled(true);
    await controller.setMode("badge");
    expect(await controller.send({ title: "Test", body: "", kind: "test" })).toBe(true);
    expect(fake.shown).toEqual([]);
    expect(badges.at(-1)).toBe(1);
  });

  it("applies the effective badge count and clears it when leaving badge modes", async () => {
    const { controller, badges } = create();
    expect(await controller.setBadgeCount(3)).toBe(false);
    expect(badges.at(-1)).toBe(0);
    await controller.setEnabled(true);
    await controller.setMode("both");
    expect(await controller.setBadgeCount(120)).toBe(true);
    expect(badges.at(-1)).toBe(120);
    await controller.setMode("banner");
    expect(badges.at(-1)).toBe(0);
  });

  it("buffers the latest click, activates the main window and opens settings", async () => {
    const { controller, fake, activations, emitted, opened } = create();
    expect(controller.takePendingClick()).toBeNull();
    fake.click({ sessionId: " s-1 ", roomId: "", extra: "ignored" });
    expect(activations).toEqual(["show"]);
    expect(emitted).toEqual([
      { channel: "codexhost://notification-click", payload: { sessionId: "s-1" } },
    ]);
    expect(controller.takePendingClick()).toEqual({ sessionId: "s-1" });
    expect(controller.takePendingClick()).toBeNull();

    await controller.openSettings();
    expect(opened).toEqual([
      "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
    ]);
  });

  it("registers Windows AUMID immediately during controller startup", async () => {
    const setAppUserModelId = vi.fn();
    const registerWindowsAumid = vi.fn();
    class FakeElectronNotification {
      static isSupported() {
        return true;
      }
      on() {
        return this;
      }
      removeAllListeners() {
        return this;
      }
      show() {}
    }

    const platform = createElectronNotificationPlatform({
      platform: "win32",
      Notification: FakeElectronNotification as never,
      setAppUserModelId,
      registerWindowsAumid,
    });
    const controller = createNotificationController(
      {
        dataDir: dir,
        activateMainWindow: () => {},
        emitToMainRenderer: () => {},
      },
      {
        platform,
        applyBadge: () => {},
        openExternal: async () => {},
      },
    );
    controllers.push(controller);

    expect(setAppUserModelId).toHaveBeenCalledTimes(1);
    expect(setAppUserModelId).toHaveBeenCalledWith(WINDOWS_APP_USER_MODEL_ID);
    expect(registerWindowsAumid).toHaveBeenCalledTimes(1);

    // Subsequent permission request / enable remains idempotent
    await controller.requestPermission();
    await controller.setEnabled(true);
    expect(setAppUserModelId).toHaveBeenCalledTimes(1);
    expect(registerWindowsAumid).toHaveBeenCalledTimes(1);
  });
});

describe("macOS bridge loader", () => {
  it("maps native permission strings", () => {
    expect(["granted", "denied", "prompt", "bogus", 3].map(normalizeNativePermission)).toEqual([
      "granted",
      "denied",
      "prompt",
      "unsupported",
      "unsupported",
    ]);
  });

  it("never throws and degrades when the addon is unavailable", async () => {
    const off = loadMacosBridge({ platform: "win32" });
    expect(off.available).toBe(false);
    expect(await off.getNotificationPermission()).toBe("unsupported");
    await expect(off.showNotification({ title: "t", body: "b" })).rejects.toThrow(/unavailable/);
    const occlusion = createOcclusionBridge(off);
    expect(occlusion.isOccluded(Buffer.alloc(8))).toBe(false);
    expect(() => occlusion.observe(Buffer.alloc(8), () => {})()).not.toThrow();

    const broken = loadMacosBridge({
      platform: "darwin",
      candidates: ["/x/a.node", "/x/b.node"],
      exists: () => true,
      loadAddon: (file) => {
        if (file.endsWith("a.node")) throw new Error("wrong architecture");
        return { installNotificationDelegate: () => {} };
      },
    });
    expect(broken.available).toBe(false);
    expect(broken.loadError).toMatch(/wrong architecture.*missing expected exports/);
  });

  it("searches resources/app/native before dist/native", () => {
    expect(macosBridgeCandidates({ resourcesPath: "/R", moduleDir: "/A/dist/main" })).toEqual([
      path.resolve("/R/app/native/codexhost_macos_bridge.node"),
      path.resolve("/R/native/codexhost_macos_bridge.node"),
      path.resolve("/A/dist/native/codexhost_macos_bridge.node"),
      path.resolve("/A/dist/main/native/codexhost_macos_bridge.node"),
    ]);
  });

  it("times out stalled permission queries and wraps delivery", async () => {
    const binding: MacosBridgeBinding = {
      installNotificationDelegate: vi.fn(),
      getNotificationPermission: () => new Promise(() => {}),
      requestNotificationPermission: async () => "denied",
      showNotification: vi.fn(async () => {}),
      isWindowOccluded: () => true,
      observeWindowOcclusion: () => () => {},
    };
    const bridge = createMacosBridge(binding);
    expect(await bridge.getNotificationPermission(10)).toBe("unsupported");
    const platform = createMacosNotificationPlatform(bridge);
    expect(await platform.requestPermission()).toBe("denied");
    await platform.show({ title: "T", body: "B", tag: null, sessionId: "s", roomId: null });
    expect(binding.showNotification).toHaveBeenCalledWith({
      title: "T",
      body: "B",
      sessionId: "s",
    });
    expect(createOcclusionBridge(bridge).isOccluded(Buffer.alloc(8))).toBe(true);
  });

  const builtAddon = path.resolve(__dirname, "../../dist/native/codexhost_macos_bridge.node");
  it.runIf(process.platform === "darwin" && existsSync(builtAddon))(
    "loads the compiled addon and degrades to unsupported outside an app bundle",
    async () => {
      const bridge = loadMacosBridge({ platform: "darwin", candidates: [builtAddon] });
      expect(bridge.available).toBe(true);
      expect(await bridge.getNotificationPermission()).toBe("unsupported");
      expect(bridge.isWindowOccluded(Buffer.alloc(8))).toBe(false);
      expect(bridge.installNotificationDelegate(() => {})).toBe(true);
    },
  );
});
