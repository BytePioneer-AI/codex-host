import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BUILTIN_NOTIFICATION_SOUNDS,
  type NotificationClickPayload,
  type NotificationPermissionState,
  type NotificationSoundConfig,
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
  buildSoundPlaybackCommands,
  ensureBuiltinSoundFile,
  synthesizeBuiltinSoundWav,
  validateCustomSoundFile,
  type NotificationSoundPlayer,
} from "../../src/main/native/notification-sound.js";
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
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: false,
      mode: "banner",
      sound: "system",
      soundVolume: 70,
      customSoundPath: null,
    });
    const saved = await persistNotificationRecord(dir, {
      enabled: true,
      mode: "both",
      sound: "chime",
      soundVolume: 45,
      customSoundPath: "/tmp/alert.wav",
    });
    expect(saved).toBe(path.join(dir, NOTIFICATIONS_FILE));
    if (process.platform !== "win32") expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: true,
      mode: "both",
      sound: "chime",
      soundVolume: 45,
      customSoundPath: "/tmp/alert.wav",
    });

    writeFileSync(saved, '{"enabled":true}');
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: true,
      mode: "banner",
      sound: "system",
      soundVolume: 70,
      customSoundPath: null,
    });
    writeFileSync(
      saved,
      '{"enabled":true,"mode":"future-mode","sound":"unknown","soundVolume":999,"customSoundPath":"relative.wav"}',
    );
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: true,
      mode: "banner",
      sound: "system",
      soundVolume: 100,
      customSoundPath: null,
    });
    writeFileSync(saved, "{corrupt");
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: false,
      mode: "banner",
      sound: "system",
      soundVolume: 70,
      customSoundPath: null,
    });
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

  const create = (
    permission: NotificationPermissionState = "granted",
    options: { soundSupported?: boolean; pickedFile?: string | null } = {},
  ) => {
    const fake = fakePlatform(permission);
    const badges: number[] = [];
    const activations: unknown[] = [];
    const emitted: unknown[] = [];
    const opened: string[] = [];
    const played: Array<{ config: NotificationSoundConfig; interrupt?: boolean }> = [];
    const soundPlayer: NotificationSoundPlayer = {
      supported: options.soundSupported ?? true,
      play: vi.fn(async (config, opts) => {
        played.push({ config, ...(opts?.interrupt ? { interrupt: true } : {}) });
        return config.sound !== "system" && config.sound !== "none" && config.soundVolume > 0;
      }),
      dispose: vi.fn(),
    };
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
        soundPlayer,
        pickSoundFile: async () => options.pickedFile ?? null,
        now: () => (clock += 2_000),
      },
    );
    controllers.push(controller);
    return { controller, fake, badges, activations, emitted, opened, played, soundPlayer };
  };

  it("reports real permission and persists enabled/mode/sound across restarts", async () => {
    const { controller } = create("prompt");
    expect(await controller.getState()).toEqual({
      enabled: false,
      permission: "prompt",
      mode: "banner",
      badgeSupported: true,
      soundSupported: true,
      sound: "system",
      soundVolume: 70,
      customSoundPath: null,
    });
    await controller.setEnabled(true);
    expect(await controller.setMode("bogus" as never)).toBe("banner");
    expect(await controller.setMode("both")).toBe("both");
    expect(await controller.setSound({ sound: "chime", soundVolume: 40 })).toEqual({
      sound: "chime",
      soundVolume: 40,
      customSoundPath: null,
    });
    await controller.whenPersisted();
    expect(JSON.parse(readFileSync(path.join(dir, NOTIFICATIONS_FILE), "utf8"))).toEqual({
      enabled: true,
      mode: "both",
      sound: "chime",
      soundVolume: 40,
      customSoundPath: null,
    });
    const restarted = create("denied").controller;
    expect(await restarted.getState()).toMatchObject({
      enabled: true,
      mode: "both",
      permission: "denied",
      sound: "chime",
      soundVolume: 40,
      customSoundPath: null,
    });
  });

  it("silences the OS banner and plays media audio for built-in or silent sound settings", async () => {
    const { controller, fake, played } = create("granted", {
      pickedFile: "/tmp/custom-chime.wav",
    });
    await controller.setEnabled(true);

    // Default "system": OS plays default sound, no media playback.
    expect(await controller.send({ title: "A", body: "1" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBeUndefined();
    expect(played).toHaveLength(0);

    // "none": OS banner is silent, no media playback.
    await controller.setSound({ sound: "none" });
    expect(await controller.send({ title: "B", body: "2" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played).toHaveLength(0);

    // Built-in media sound: OS banner is silent and media player runs at configured volume.
    await controller.setSound({ sound: "bell", soundVolume: 55 });
    expect(await controller.send({ title: "C", body: "3" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played.at(-1)).toEqual({
      config: { sound: "bell", soundVolume: 55, customSoundPath: null },
    });

    // Preview interrupts previous playback and honors overrides.
    expect(await controller.previewSound({ sound: "ping", soundVolume: 80 })).toBe(true);
    expect(played.at(-1)).toEqual({
      config: { sound: "ping", soundVolume: 80, customSoundPath: null },
      interrupt: true,
    });

    // Volume 0 keeps banner silent without playing media audio.
    const beforeZero = played.length;
    await controller.setSound({ soundVolume: 0 });
    expect(await controller.send({ title: "D", body: "4" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played).toHaveLength(beforeZero);

    // File picker returns sanitized absolute path.
    expect(await controller.pickSoundFile()).toBe("/tmp/custom-chime.wav");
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
    await platform.show({
      title: "T2",
      body: "B2",
      tag: null,
      sessionId: null,
      roomId: null,
      silent: true,
    });
    expect(binding.showNotification).toHaveBeenLastCalledWith({
      title: "T2",
      body: "B2",
      silent: true,
    });
    expect(createOcclusionBridge(bridge).isOccluded(Buffer.alloc(8))).toBe(true);
  });

  it("synthesizes cached built-in WAV files and builds safe cross-platform playback commands", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-sound-"));
    try {
      for (const preset of BUILTIN_NOTIFICATION_SOUNDS) {
        const wav = synthesizeBuiltinSoundWav(preset);
        expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
        expect(wav.length).toBeGreaterThan(10_000);
        const cached = ensureBuiltinSoundFile(tmpDir, preset);
        expect(existsSync(cached)).toBe(true);
        expect(statSync(cached).size).toBe(wav.length);
      }

      const customWav = path.join(tmpDir, "ping.wav");
      writeFileSync(customWav, synthesizeBuiltinSoundWav("ping"));
      expect(validateCustomSoundFile(customWav, "darwin")).toBe(customWav);
      expect(validateCustomSoundFile(path.join(tmpDir, "notes.txt"), "darwin")).toBeNull();
      expect(validateCustomSoundFile("relative/ping.wav", "darwin")).toBeNull();

      expect(buildSoundPlaybackCommands("darwin", "/tmp/a.wav", 40)).toEqual([
        { file: "/usr/bin/afplay", args: ["-v", "0.400", "/tmp/a.wav"] },
      ]);
      const winCmds = buildSoundPlaybackCommands("win32", "C:\\tmp\\a's.wav", 65);
      expect(winCmds[0]?.file).toBe("powershell.exe");
      expect(winCmds[0]?.env?.CODEXHOST_SOUND_FILE).toBe("C:\\tmp\\a's.wav");
      expect(winCmds[0]?.env?.CODEXHOST_SOUND_VOLUME).toBe("0.650");
      expect(winCmds[0]?.args.join(" ")).not.toContain("a's.wav");
      expect(buildSoundPlaybackCommands("linux", "/tmp/a.wav", 50).map((c) => c.file)).toEqual([
        "paplay",
        "pw-play",
        "ffplay",
        "aplay",
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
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
