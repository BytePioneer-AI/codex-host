import { EventEmitter } from "node:events";
import {
  existsSync,
  promises as fsp,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BUILTIN_NOTIFICATION_SOUNDS,
  type BadgeSession,
  type NotificationClickPayload,
  type NotificationPermissionState,
  type NotificationSoundConfig,
} from "../../src/shared/contracts.js";
import { createLiveActivityController } from "../../src/main/native/live-activity.js";
import {
  createMacosBridge,
  createOcclusionBridge,
  loadMacosBridge,
  macosBridgeCandidates,
  normalizeNativePermission,
  type MacosBridgeBinding,
} from "../../src/main/native/macos-bridge.js";
import {
  CODEX_SOUND_DIR_RETRY_MS,
  buildSoundPlaybackCommands,
  createNotificationSoundPlayer,
  codexSoundDirectory,
  scalePcm16WavBuffer,
  validateCustomSoundFile,
  type NotificationSoundPlayer,
} from "../../src/main/native/notification-sound.js";
import {
  EVENT_ID_DEDUP_MAX_ENTRIES,
  EVENT_ID_DEDUP_WINDOW_MS,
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

  it("deduplicates by eventId within 60s, evicts oldest past 256 entries, and preserves same-tag throttling", () => {
    const state = new NotificationState({ enabled: true, mode: "banner" });
    expect(state.tryAcquireSendSlot(0, "s1", "evt-1")).toBe(true);

    // Same tag with a distinct eventId still obeys the 1s tag throttle, and a throttled eventId is not poisoned.
    expect(state.tryAcquireSendSlot(500, "s1", "evt-2")).toBe(false);
    expect(state.tryAcquireSendSlot(1_500, "s1", "evt-2")).toBe(true);

    // Duplicate eventId is suppressed even after the 1s same-tag window expires or with a different tag.
    expect(state.tryAcquireSendSlot(2_000, "s1", "evt-1")).toBe(false);
    expect(state.tryAcquireSendSlot(59_999, "other-tag", "evt-1")).toBe(false);

    // After the 60s window expires, the eventId can be accepted again.
    expect(state.tryAcquireSendSlot(EVENT_ID_DEDUP_WINDOW_MS, "s1", "evt-1")).toBe(true);

    // Bounded capacity (256 entries): oldest eventId is evicted once capacity is exceeded.
    const bounded = new NotificationState({ enabled: true, mode: "banner" });
    let nowMs = 0;
    for (let i = 0; i < EVENT_ID_DEDUP_MAX_ENTRIES + 1; i += 1) {
      nowMs += 600;
      expect(bounded.tryAcquireSendSlot(nowMs, null, `evt-${String(i)}`)).toBe(true);
    }
    expect(bounded.tryAcquireSendSlot(nowMs + 600, null, "evt-0")).toBe(true);
  });

  it("sanitizes payloads and strictly validates optional eventId", () => {
    expect(sanitizeNotificationPayload({ title: "  ", body: "" })).toBeNull();
    expect(
      sanitizeNotificationPayload({
        title: ` ${"t".repeat(300)} `,
        body: "b",
        tag: " ",
        sessionId: "s1",
      }),
    ).toEqual({ title: "t".repeat(200), body: "b", tag: null, sessionId: "s1", roomId: null });

    expect(
      sanitizeNotificationPayload({
        title: "Done",
        body: "ok",
        eventId: "  0123456789abcdef0123456789abcdef  ",
      }),
    ).toEqual({
      title: "Done",
      body: "ok",
      eventId: "0123456789abcdef0123456789abcdef",
      tag: null,
      sessionId: null,
      roomId: null,
    });

    // Overlong, whitespace-containing, or control-character eventIds are dropped.
    for (const invalidEventId of ["", "   ", "a".repeat(129), "bad id", "bad\nid"]) {
      expect(
        sanitizeNotificationPayload({ title: "Done", body: "ok", eventId: invalidEventId })
          ?.eventId,
      ).toBeUndefined();
    }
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
      sound: "default",
      soundVolume: 70,
      customSoundPath: null,
    });
    const saved = await persistNotificationRecord(dir, {
      enabled: true,
      mode: "both",
      sound: "Basso",
      soundVolume: 45,
      customSoundPath: "/tmp/alert.wav",
    });
    expect(saved).toBe(path.join(dir, NOTIFICATIONS_FILE));
    if (process.platform !== "win32") expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: true,
      mode: "both",
      sound: "Basso",
      soundVolume: 45,
      customSoundPath: "/tmp/alert.wav",
    });

    writeFileSync(saved, JSON.stringify({ enabled: true, sound: "drop", soundVolume: 0 }));
    expect(loadNotificationRecord(dir)).toMatchObject({ sound: "Tink", soundVolume: 0 });
    expect(loadNotificationRecord(dir, ["default", "classic"])).toMatchObject({
      sound: "default",
      soundVolume: 0,
    });

    writeFileSync(saved, '{"enabled":true}');
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: true,
      mode: "banner",
      sound: "default",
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
      sound: "default",
      soundVolume: 100,
      customSoundPath: null,
    });
    writeFileSync(saved, "{corrupt");
    expect(loadNotificationRecord(dir)).toEqual({
      enabled: false,
      mode: "banner",
      sound: "default",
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
    options: {
      liveActivity?: ReturnType<typeof createLiveActivityController>;
      soundSupported?: boolean;
      pickedFile?: string | null;
      playableFile?: (config: NotificationSoundConfig) => string | null;
    } = {},
  ) => {
    const fake = fakePlatform(permission);
    const badges: number[] = [];
    const badgeSessions: Array<readonly BadgeSession[]> = [];
    const activations: unknown[] = [];
    const emitted: unknown[] = [];
    const opened: string[] = [];
    const played: Array<{ config: NotificationSoundConfig; interrupt?: boolean }> = [];
    const soundPlayer: NotificationSoundPlayer = {
      supported: options.soundSupported ?? true,
      presets: BUILTIN_NOTIFICATION_SOUNDS,
      builtinSounds: async () =>
        BUILTIN_NOTIFICATION_SOUNDS.map((sound) => ({ sound, available: true })),
      resolvePlayableFile: vi.fn(async (config) => {
        if (options.playableFile) return options.playableFile(config);
        return config.sound === "none" ? null : "/tmp/builtin.wav";
      }),
      play: vi.fn(async (config, opts) => {
        played.push({ config, ...(opts?.interrupt ? { interrupt: true } : {}) });
        return config.sound !== "none" && config.soundVolume > 0;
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
        ...(options.liveActivity ? { liveActivity: options.liveActivity } : {}),
        applyBadge: (count, sessions) => {
          badges.push(count);
          badgeSessions.push(sessions);
        },
        openExternal: async (url) => {
          opened.push(url);
        },
        soundPlayer,
        pickSoundFile: async () => options.pickedFile ?? null,
        now: () => (clock += 2_000),
      },
    );
    controllers.push(controller);
    return {
      controller,
      fake,
      badges,
      badgeSessions,
      activations,
      emitted,
      opened,
      played,
      soundPlayer,
    };
  };

  it("only publishes Live Activities after re-enabling is persisted", async () => {
    const sync = vi.fn(async () => {});
    const liveActivity = createLiveActivityController({
      backend: {
        supported: true,
        areSystemActivitiesEnabled: () => true,
        sync,
        endAll: async () => {},
      },
    });
    const { controller } = create("granted", { liveActivity });
    expect(await controller.setLiveActivityEnabled!(false)).toBe(false);
    const running = { phase: "running", runningCount: 1, pendingCount: 0 } as const;
    const rename = vi.spyOn(fsp, "rename");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let failSave!: () => void;
      const saving = new Promise<void>((resolve) => {
        rename.mockImplementationOnce(
          () =>
            new Promise<void>((_, reject) => {
              failSave = () => reject(new Error("save failed"));
              resolve();
            }),
        );
      });
      const enabling = controller.setLiveActivityEnabled!(true);
      await saving;
      const secondEnable = controller.setLiveActivityEnabled!(true);
      const pendingState = await controller.getState();
      await controller.updateLiveActivity!(running);
      await controller.setMode("both");
      failSave();
      await expect(enabling).rejects.toThrow("save failed");
      await expect(secondEnable).resolves.toBe(false);
      await controller.whenPersisted();
      expect(await controller.getState()).toMatchObject({ liveActivityEnabled: false });
      expect(pendingState.liveActivityEnabled).toBe(false);
      expect(loadNotificationRecord(dir)).toMatchObject({
        mode: "both",
        liveActivityEnabled: false,
      });
      expect(sync).not.toHaveBeenCalled();
    } finally {
      rename.mockRestore();
      log.mockRestore();
    }

    expect(await controller.setLiveActivityEnabled!(true)).toBe(true);
    expect(loadNotificationRecord(dir).liveActivityEnabled).toBe(true);
    await controller.updateLiveActivity!(running);
    expect(sync).toHaveBeenCalledWith(expect.objectContaining({ phase: "running" }));
    controller.dispose();
  });

  it("keeps Live Activities enabled when overlapping disables roll back", async () => {
    const endAll = vi.fn(async () => {});
    const liveActivity = createLiveActivityController({
      backend: {
        supported: true,
        areSystemActivitiesEnabled: () => true,
        sync: async () => {},
        endAll,
      },
    });
    const { controller } = create("granted", { liveActivity });
    await controller.setLiveActivityEnabled!(true);
    const rename = vi.spyOn(fsp, "rename").mockRejectedValueOnce(new Error("save failed"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const first = controller.setLiveActivityEnabled!(false);
      const second = controller.setLiveActivityEnabled!(false);
      await expect(first).rejects.toThrow("save failed");
      await expect(second).resolves.toBe(true);
      expect((await controller.getState()).liveActivityEnabled).toBe(true);
      expect(loadNotificationRecord(dir).liveActivityEnabled).toBe(true);
      expect(endAll).not.toHaveBeenCalled();
    } finally {
      rename.mockRestore();
      log.mockRestore();
      controller.dispose();
    }
  });

  it("reports real permission and persists enabled/mode/sound across restarts", async () => {
    const { controller } = create("prompt");
    expect(await controller.getState()).toEqual({
      enabled: false,
      permission: "prompt",
      mode: "banner",
      badgeSupported: true,
      soundSupported: true,
      sound: "default",
      soundVolume: 70,
      customSoundPath: null,
    });
    await controller.setEnabled(true);
    expect(await controller.setMode("bogus" as never)).toBe("banner");
    expect(await controller.setMode("both")).toBe("both");
    expect(await controller.setSound({ sound: "Basso", soundVolume: 40 })).toEqual({
      sound: "Basso",
      soundVolume: 40,
      customSoundPath: null,
    });
    await controller.whenPersisted();
    expect(JSON.parse(readFileSync(path.join(dir, NOTIFICATIONS_FILE), "utf8"))).toEqual({
      enabled: true,
      mode: "both",
      sound: "Basso",
      soundVolume: 40,
      customSoundPath: null,
    });
    const restarted = create("denied").controller;
    expect(await restarted.getState()).toMatchObject({
      enabled: true,
      mode: "both",
      permission: "denied",
      sound: "Basso",
      soundVolume: 40,
      customSoundPath: null,
    });
  });

  it("returns the latest notification settings when sound discovery finishes", async () => {
    const { controller, soundPlayer } = create();
    await controller.setEnabled(true);
    let finishLookup!: () => void;
    soundPlayer.builtinSounds = () =>
      new Promise((resolve) => {
        finishLookup = () => resolve([{ sound: "classic", available: true }]);
      });

    const pending = controller.getState(true);
    await vi.waitFor(() => expect(finishLookup).toBeDefined());
    await controller.setMode("badge");
    await controller.setEnabled(false);
    finishLookup();

    expect(await pending).toMatchObject({
      enabled: false,
      mode: "badge",
      builtinSounds: [{ sound: "classic", available: true }],
    });
  });

  it("silences the OS banner and plays media audio for built-in or silent sound settings", async () => {
    const { controller, fake, played } = create("granted", {
      pickedFile: "/tmp/custom-chime.wav",
    });
    await controller.setEnabled(true);

    // The Codex default plays on the media channel when installed.
    expect(await controller.send({ title: "A", body: "1" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played).toEqual([
      { config: { sound: "default", soundVolume: 70, customSoundPath: null } },
    ]);

    // "none": OS banner is silent, no media playback.
    await controller.setSound({ sound: "none" });
    expect(await controller.send({ title: "B", body: "2" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played).toHaveLength(1);

    // Built-in media sound: OS banner is silent and media player runs at configured volume.
    await controller.setSound({ sound: "classic", soundVolume: 55 });
    expect(await controller.send({ title: "C", body: "3" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played.at(-1)).toEqual({
      config: { sound: "classic", soundVolume: 55, customSoundPath: null },
    });

    // Preview interrupts previous playback and honors overrides.
    expect(await controller.previewSound({ sound: "Ping", soundVolume: 80 })).toBe(true);
    expect(played.at(-1)).toEqual({
      config: { sound: "Ping", soundVolume: 80, customSoundPath: null },
      interrupt: true,
    });

    // Volume 0 keeps banner silent without playing media audio.
    const beforeZero = played.length;
    await controller.setSound({ soundVolume: 0 });
    expect(await controller.send({ title: "D", body: "4" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBe(true);
    expect(played).toHaveLength(beforeZero);

    // File picker authorizes the chosen path; arbitrary unpicked paths are rejected.
    await expect(
      controller.setSound({ sound: "custom", customSoundPath: "/tmp/unpicked.wav" }),
    ).rejects.toThrow(/file picker/i);
    expect(
      await controller.previewSound({ sound: "custom", customSoundPath: "/tmp/unpicked.wav" }),
    ).toBe(false);
    expect(await controller.pickSoundFile()).toBe("/tmp/custom-chime.wav");
    expect(
      await controller.setSound({ sound: "custom", customSoundPath: "/tmp/custom-chime.wav" }),
    ).toEqual({
      sound: "custom",
      soundVolume: 0,
      customSoundPath: "/tmp/custom-chime.wav",
    });
  });

  it("snapshots sound config across banner delivery and falls back when media file is missing", async () => {
    let playable = true;
    const { controller, fake, played } = create("granted", {
      playableFile: (config) => (playable && config.sound !== "none" ? "/tmp/s.wav" : null),
    });
    await controller.setEnabled(true);
    await controller.setSound({ sound: "Basso", soundVolume: 65 });

    // Mutating sound preset while platform.show() is awaiting still plays the pre-delivery snapshot.
    let releaseShow!: () => void;
    vi.mocked(fake.platform.show).mockImplementationOnce(
      async (notification) =>
        new Promise<void>((resolve) => {
          fake.shown.push(notification);
          releaseShow = resolve;
        }),
    );
    const pendingSend = controller.send({ title: "Race", body: "check" });
    await vi.waitFor(() => expect(fake.shown).toHaveLength(1));
    await controller.setSound({ sound: "default" });
    releaseShow();
    expect(await pendingSend).toBe(true);
    expect(fake.shown[0]?.silent).toBe(true);
    expect(played.at(-1)).toEqual({
      config: { sound: "Basso", soundVolume: 65, customSoundPath: null },
    });

    // When a media file cannot be resolved at non-zero volume, fall back to OS sound (not silent).
    playable = false;
    await controller.setSound({ sound: "classic", soundVolume: 60 });
    const playedBefore = played.length;
    expect(await controller.send({ title: "Fallback", body: "missing" })).toBe(true);
    expect(fake.shown.at(-1)?.silent).toBeUndefined();
    expect(played).toHaveLength(playedBefore);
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
      { title: "Done", body: "x", tag: "t", sessionId: "s1", roomId: null, silent: true },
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
    const { controller, badges, badgeSessions } = create();
    const sessions = [{ sessionId: "s-1", title: "One", waiting: false }];
    expect(await controller.setBadgeCount(3, sessions)).toBe(false);
    expect(badges.at(-1)).toBe(0);
    expect(badgeSessions.at(-1)).toEqual([]);
    await controller.setEnabled(true);
    await controller.setMode("both");
    expect(await controller.setBadgeCount(120, sessions)).toBe(true);
    expect(badges.at(-1)).toBe(120);
    expect(badgeSessions.at(-1)).toEqual(sessions);
    await controller.setMode("banner");
    expect(badges.at(-1)).toBe(0);
    expect(badgeSessions.at(-1)).toEqual([]);
  });

  it("buffers the latest click, reports hasPendingClick without consuming, activates the main window and opens settings", async () => {
    const { controller, fake, activations, emitted, opened } = create();
    expect(controller.hasPendingClick?.()).toBe(false);
    expect(controller.takePendingClick()).toBeNull();
    fake.click({ sessionId: " s-1 ", roomId: "", extra: "ignored" });
    expect(activations).toEqual(["show"]);
    expect(emitted).toEqual([
      { channel: "codexhost://notification-click", payload: { sessionId: "s-1" } },
    ]);
    expect(controller.hasPendingClick?.()).toBe(true);
    expect(controller.takePendingClick()).toEqual({ sessionId: "s-1" });
    expect(controller.hasPendingClick?.()).toBe(false);
    expect(controller.takePendingClick()).toBeNull();

    // The Dock menu opens a session by route: only a local page can take a pending click, while a
    // route also leaves a remote host's page.
    // A click left over from that page must not replace the session chosen afterwards.
    fake.click({ sessionId: "s-1" });
    controller.openSession("s 2&x");
    expect(activations.at(-1)).toEqual({ route: "/?session=s%202%26x" });
    expect(emitted).toHaveLength(2);
    expect(controller.takePendingClick()).toBeNull();

    fake.click({ sessionId: "s-1" });
    controller.openRoom("team /&?");
    expect(activations.at(-1)).toEqual({ route: "/?room=team%20%2F%26%3F" });
    expect(controller.takePendingClick()).toBeNull();

    await controller.openSettings();
    expect(opened).toEqual([
      "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
    ]);
  });

  it("suppresses duplicate banner and sound playback when the same eventId arrives twice", async () => {
    const { controller, fake, played } = create("granted");
    await controller.setEnabled(true);
    await controller.setSound({ sound: "Basso", soundVolume: 60 });

    const eventId = "0123456789abcdef0123456789abcdef";
    expect(
      await controller.send({
        title: "Approval needed",
        body: "Run command",
        tag: "s1",
        sessionId: "s1",
        eventId,
      }),
    ).toBe(true);
    expect(fake.shown).toHaveLength(1);
    expect(played).toHaveLength(1);

    // Second delivery with the same eventId (e.g. wake overlap between SSE and WS) is fully suppressed.
    expect(
      await controller.send({
        title: "Approval needed",
        body: "Run command",
        tag: "s1",
        sessionId: "s1",
        eventId,
      }),
    ).toBe(false);
    expect(fake.shown).toHaveLength(1);
    expect(played).toHaveLength(1);

    // Next distinct eventId on the same session succeeds.
    expect(
      await controller.send({
        title: "Turn completed",
        body: "Done",
        tag: "s1",
        sessionId: "s1",
        eventId: "fedcba9876543210fedcba9876543210",
      }),
    ).toBe(true);
    expect(fake.shown).toHaveLength(2);
    expect(played).toHaveLength(2);
  });

  it("releases eventId dedup when platform.show() throws so retries are not suppressed", async () => {
    const { controller, fake } = create("granted");
    await controller.setEnabled(true);
    const eventId = "11111111222222223333333344444444";

    vi.mocked(fake.platform.show).mockRejectedValueOnce(new Error("native show failed"));
    await expect(
      controller.send({
        title: "Retry me",
        body: "Transient failure",
        sessionId: "s-retry",
        eventId,
      }),
    ).rejects.toThrow("native show failed");
    expect(fake.shown).toHaveLength(0);

    expect(
      await controller.send({
        title: "Retry me",
        body: "Succeeded on retry",
        sessionId: "s-retry",
        eventId,
      }),
    ).toBe(true);
    expect(fake.shown).toHaveLength(1);
  });

  it("releases eventId dedup when banners are disabled while resolving media sound", async () => {
    const { controller, fake, played, soundPlayer } = create("granted");
    await controller.setEnabled(true);
    const eventId = "22222222333333334444444455555555";
    let releaseLookup!: (file: string | null) => void;
    vi.mocked(soundPlayer.resolvePlayableFile).mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          releaseLookup = resolve;
        }),
    );

    const pendingSend = controller.send({
      title: "Deferred",
      body: "Banner disabled mid-flight",
      sessionId: "s-cancel",
      eventId,
    });
    await vi.waitFor(() => expect(releaseLookup).toBeDefined());
    await controller.setMode("badge");
    releaseLookup("/tmp/builtin.wav");

    expect(await pendingSend).toBe(false);
    expect(fake.shown).toHaveLength(0);
    expect(played).toHaveLength(0);

    // The eventId was released, so a later delivery after re-enabling banners succeeds.
    await controller.setMode("banner");
    expect(
      await controller.send({
        title: "Deferred",
        body: "Succeeded after re-enabling",
        sessionId: "s-cancel",
        eventId,
      }),
    ).toBe(true);
    expect(fake.shown).toHaveLength(1);
  });

  it("registers the Windows AUMID at startup without initializing the toast presenter while disabled", async () => {
    const setAppUserModelId = vi.fn();
    const registerWindowsAumid = vi.fn();
    // In Electron this probe also registers a toast activator and can rewrite the
    // installer's Start Menu link even before the first notification is shown.
    const probe = vi.fn(() => true);
    class FakeElectronNotification {
      static isSupported = probe;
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

    // Startup, renderer synchronization and opening settings are passive reads.
    expect((await controller.getState()).enabled).toBe(false);
    expect((await controller.getState(true)).permission).toBe("prompt");
    expect(probe).not.toHaveBeenCalled();

    probe.mockReturnValueOnce(false);
    expect(await controller.requestPermission()).toBe("unsupported");
    expect((await controller.getState()).permission).toBe("unsupported");
    expect(await controller.requestPermission()).toBe("granted");
    await controller.setEnabled(true);
    // A previous grant must not mask a later loss of support while enabled.
    probe.mockReturnValueOnce(false);
    expect((await controller.getState()).permission).toBe("unsupported");
    expect((await controller.getState()).permission).toBe("granted");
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

  it.each(["darwin", "win32", "linux"] as const)(
    "resolves only local %s presets and handles missing sounds",
    async (platform) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-sounds-"));
      try {
        const file = path.join(dir, "codex-notification.wav");
        const glass = path.join(dir, "Glass.aiff");
        writeFileSync(file, "fixture");
        writeFileSync(glass, "fixture");
        const player = createNotificationSoundPlayer({
          platform,
          dataDir: dir,
          getCodexSoundDirectory: async () => dir,
          macosSoundsDir: dir,
        });
        const options = await player.builtinSounds();
        expect(options.map((item) => item.sound)).toEqual(
          platform === "darwin"
            ? ["default", "classic", "Basso", "Glass", "Ping", "Pop", "Purr", "Tink"]
            : ["default", "classic"],
        );
        expect(options.filter((item) => item.available).map((item) => item.sound)).toEqual(
          platform === "darwin" ? ["default", "Glass"] : ["default"],
        );
        const base = { soundVolume: 50, customSoundPath: null };
        expect(await player.resolvePlayableFile({ ...base, sound: "default" })).toBe(file);
        expect(await player.resolvePlayableFile({ ...base, sound: "Glass" })).toBe(
          platform === "darwin" ? glass : null,
        );
        rmSync(file);
        expect(await player.resolvePlayableFile({ ...base, sound: "default" })).toBeNull();
        const relative =
          platform === "darwin"
            ? "Contents/Resources"
            : platform === "win32"
              ? "app/resources"
              : "resources";
        expect(codexSoundDirectory(platform, dir)).toBe(path.join(dir, relative));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("validates audio files and builds safe cross-platform playback commands", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-sound-"));
    try {
      // Two signed 16-bit samples in a minimal PCM WAVE.
      const pingWav = Buffer.from(
        "524946462800000057415645666d7420100000000100010080bb000000770100020010006461746104000000004000c0",
        "hex",
      );
      const customWav = path.join(tmpDir, "ping.wav");
      writeFileSync(customWav, pingWav);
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

      const mediaPath = (file: string) =>
        buildSoundPlaybackCommands("win32", file, 70)[0]?.env?.CODEXHOST_SOUND_FILE;
      const builtin =
        "D:\\Program Files\\WindowsApps\\Codex\\app\\resources\\codex-notification.wav";
      expect(mediaPath("\\\\?\\" + builtin)).toBe(builtin);
      expect(mediaPath("\\\\?\\UNC\\server\\share\\codex-classic.wav")).toBe(
        "\\\\server\\share\\codex-classic.wav",
      );
      const verbatimOnly = "\\\\?\\D:\\sounds.\\ping.wav";
      expect(mediaPath(verbatimOnly)).toBe(verbatimOnly);

      expect(buildSoundPlaybackCommands("linux", "/tmp/a.wav", 50).map((c) => c.file)).toEqual([
        "paplay",
        "pw-play",
        "ffplay",
        "aplay",
      ]);

      const halfWav = scalePcm16WavBuffer(pingWav, 0.5);
      expect(halfWav).not.toBeNull();
      const maxAbs = (buf: Buffer) => {
        let peak = 0;
        for (let i = 44; i < buf.length; i += 2) {
          peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
        }
        return peak;
      };
      expect(maxAbs(halfWav!)).toBeLessThanOrEqual(Math.ceil(maxAbs(pingWav) * 0.5) + 1);
      expect(maxAbs(halfWav!)).toBeGreaterThan(Math.floor(maxAbs(pingWav) * 0.45));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("checks playback exit codes before claiming success and stops interrupted previews", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-player-"));
    try {
      writeFileSync(path.join(tmpDir, "codex-notification.wav"), "fixture");
      writeFileSync(path.join(tmpDir, "codex-classic.wav"), "fixture");
      const invoked: string[] = [];
      const player = createNotificationSoundPlayer({
        platform: "linux",
        dataDir: tmpDir,
        getCodexSoundDirectory: async () => tmpDir,
        spawnProcess: (file) => {
          invoked.push(file);
          const child = new EventEmitter() as ChildProcess;
          (child as { killed: boolean }).killed = false;
          (child as { exitCode: number | null }).exitCode = null;
          child.kill = () => {
            (child as { killed: boolean }).killed = true;
            queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
            return true;
          };
          queueMicrotask(() => {
            // paplay spawns then exits non-zero -> must fall back to pw-play
            const exitCode = file === "pw-play" ? 0 : 1;
            (child as { exitCode: number | null }).exitCode = exitCode;
            child.emit("exit", exitCode, null);
          });
          return child;
        },
      });
      expect(await player.play({ sound: "default", soundVolume: 70, customSoundPath: null })).toBe(
        true,
      );
      expect(invoked).toEqual(["paplay", "pw-play"]);

      // All candidates exiting non-zero must return false
      const failingPlayer = createNotificationSoundPlayer({
        platform: "darwin",
        dataDir: tmpDir,
        getCodexSoundDirectory: async () => tmpDir,
        spawnProcess: () => {
          const child = new EventEmitter() as ChildProcess;
          (child as { killed: boolean }).killed = false;
          (child as { exitCode: number | null }).exitCode = null;
          child.kill = () => true;
          queueMicrotask(() => {
            (child as { exitCode: number | null }).exitCode = 1;
            child.emit("exit", 1, null);
          });
          return child;
        },
      });
      expect(
        await failingPlayer.play({ sound: "default", soundVolume: 70, customSoundPath: null }),
      ).toBe(false);

      // Interrupting a preview stops its candidate chain without starting fallback players
      const previewCalls: string[] = [];
      let firstChild: ChildProcess | null = null;
      const previewPlayer = createNotificationSoundPlayer({
        platform: "linux",
        dataDir: tmpDir,
        getCodexSoundDirectory: async () => tmpDir,
        spawnProcess: (file) => {
          previewCalls.push(file);
          const child = new EventEmitter() as ChildProcess;
          (child as { killed: boolean }).killed = false;
          (child as { exitCode: number | null }).exitCode = null;
          child.kill = () => {
            (child as { killed: boolean }).killed = true;
            queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
            return true;
          };
          if (firstChild === null) {
            firstChild = child;
          } else {
            queueMicrotask(() => {
              (child as { exitCode: number | null }).exitCode = 0;
              child.emit("exit", 0, null);
            });
          }
          return child;
        },
      });
      const firstPreview = previewPlayer.play(
        { sound: "default", soundVolume: 70, customSoundPath: null },
        { interrupt: true },
      );
      await vi.waitFor(() => expect(previewCalls).toEqual(["paplay"]));
      const secondPreview = previewPlayer.play(
        { sound: "classic", soundVolume: 70, customSoundPath: null },
        { interrupt: true },
      );
      expect(await Promise.all([firstPreview, secondPreview])).toEqual([true, true]);
      expect(previewCalls).toEqual(["paplay", "paplay"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries codex sound directory discovery after cooldown on null/error and caches hits permanently", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-sound-retry-"));
    const nowSpy = vi.spyOn(Date, "now");
    try {
      const file = path.join(dir, "codex-notification.wav");
      writeFileSync(file, "fixture");
      let nowMs = 1_000_000;
      nowSpy.mockImplementation(() => nowMs);
      const getCodexSoundDirectory = vi
        .fn<() => Promise<string | null>>()
        .mockRejectedValueOnce(new Error("transient timeout"))
        .mockResolvedValueOnce(dir);
      const player = createNotificationSoundPlayer({
        platform: "darwin",
        dataDir: dir,
        getCodexSoundDirectory,
      });
      const config: NotificationSoundConfig = {
        sound: "default",
        soundVolume: 70,
        customSoundPath: null,
      };

      expect(await player.resolvePlayableFile(config)).toBeNull();
      expect(getCodexSoundDirectory).toHaveBeenCalledTimes(1);

      // Inside cooldown window: stays negatively cached without re-probing.
      nowMs += CODEX_SOUND_DIR_RETRY_MS - 1;
      expect(await player.resolvePlayableFile(config)).toBeNull();
      expect(getCodexSoundDirectory).toHaveBeenCalledTimes(1);

      // After cooldown expires: retries, finds the directory, and caches it permanently.
      nowMs += 1;
      expect(await player.resolvePlayableFile(config)).toBe(file);
      expect(getCodexSoundDirectory).toHaveBeenCalledTimes(2);

      nowMs += CODEX_SOUND_DIR_RETRY_MS * 10;
      expect(await player.resolvePlayableFile(config)).toBe(file);
      expect(getCodexSoundDirectory).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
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
