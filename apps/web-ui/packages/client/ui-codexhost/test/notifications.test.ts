import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disableNotifications,
  enableNotifications,
  ensureServiceWorker,
  isIosBrowserTab,
  notificationSoundConfig,
  notificationState,
  pickNotificationSoundFile,
  previewNotificationSound,
  resubmitNotifications,
  sendTestNotification,
  setNotificationSound,
  shouldDeliverShellNotification,
  vapidKeysMatch,
} from "../src/client/notifications.ts";
import {
  buildShellNotificationPayload,
  deliverShellNotificationMessage,
  getShellNotificationBridge,
  isNativeShell,
  reportShellMediaActivity,
  resolveShellHandoffViewingTarget,
  watchShellNotificationHandoff,
  type ShellNotificationBridge,
  type ShellNotificationPermission,
  type ShellNotificationState,
} from "../src/client/shell-notifications.ts";

it("forwards both group and speaker IDs to the badge tracker even without banner permission", async () => {
  const { bridge } = fakeShellBridge({ enabled: true, permission: "denied" });
  const recordBadgeNotification = vi.fn();
  await deliverShellNotificationMessage({
    bridge,
    message: { kind: "turn", title: "Group", body: "Hello", roomId: "room", sessionId: "speaker" },
    isViewingTarget: () => false,
    recordBadgeNotification,
  });
  expect(recordBadgeNotification).toHaveBeenCalledWith({
    roomId: "room",
    sessionId: "speaker",
    kind: "turn",
  });
});

function fakeBrowserWindow(overrides: Record<string, unknown> = {}): Window {
  return {
    isSecureContext: true,
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      maxTouchPoints: 0,
    },
    matchMedia: () => ({ matches: false }),
    ...overrides,
  } as unknown as Window;
}

function fakeShellBridge(initial: Partial<ShellNotificationState> = {}) {
  let state: ShellNotificationState = {
    ...initial,
    enabled: initial.enabled ?? false,
    permission: initial.permission ?? "prompt",
  };
  const clicks = new Set<(payload: { sessionId?: string }) => void>();
  const bridge: ShellNotificationBridge = {
    getState: vi.fn(async () => state),
    requestPermission: vi.fn(async (): Promise<ShellNotificationPermission> => state.permission),
    setEnabled: vi.fn(async (enabled: boolean) => {
      state = { ...state, enabled };
      return state.enabled;
    }),
    send: vi.fn(async () => true),
    onClick: vi.fn((listener) => {
      clicks.add(listener);
      return () => clicks.delete(listener);
    }),
    openSystemSettings: vi.fn(async () => undefined),
  };
  return {
    bridge,
    setState(next: ShellNotificationState) {
      state = next;
    },
    emitClick(sessionId?: string) {
      for (const listener of clicks) listener(sessionId === undefined ? {} : { sessionId });
    },
  };
}

describe("shell-notifications carrier detection", () => {
  it("recognizes Desktop shell, Android shell, and generic native shell flags", () => {
    expect(isNativeShell(fakeBrowserWindow())).toBe(false);
    expect(isNativeShell(fakeBrowserWindow({ __CODEXHOST_DESKTOP_SHELL__: true }))).toBe(true);
    expect(
      isNativeShell(
        fakeBrowserWindow({ __codexhostAndroidHostSwitcher: { openHostSwitcher: () => {} } }),
      ),
    ).toBe(true);
    expect(isNativeShell(fakeBrowserWindow({ __CODEXHOST_NATIVE_SHELL__: true }))).toBe(true);
  });

  it("validates required methods before returning the shell notification bridge", () => {
    expect(getShellNotificationBridge(fakeBrowserWindow())).toBeUndefined();
    expect(
      getShellNotificationBridge(
        fakeBrowserWindow({ __codexhostNotifications: { getState: async () => ({}) } }),
      ),
    ).toBeUndefined();
    const { bridge } = fakeShellBridge();
    expect(
      getShellNotificationBridge(fakeBrowserWindow({ __codexhostNotifications: bridge })),
    ).toBe(bridge);
  });

  it("forwards optional eventId in notification payloads and signals handoff when connected", async () => {
    expect(
      buildShellNotificationPayload({
        kind: "turn",
        title: "Done",
        body: "Reply ready",
        eventId: "0123456789abcdef0123456789abcdef",
        tag: "s1",
        sessionId: "s1",
      }),
    ).toEqual({
      kind: "turn",
      title: "Done",
      body: "Reply ready",
      eventId: "0123456789abcdef0123456789abcdef",
      tag: "s1",
      sessionId: "s1",
    });

    expect(
      buildShellNotificationPayload({
        kind: "turn",
        title: "Done",
        body: "Reply ready",
      }),
    ).toEqual({
      kind: "turn",
      title: "Done",
      body: "Reply ready",
    });

    // Legacy shells without notifyReady degrade into a no-op.
    const listeners = new Set<() => void>();
    let state: string | undefined = "connecting";
    const connection = {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const emitState = (next: string | undefined) => {
      state = next;
      for (const listener of [...listeners]) listener();
    };

    const legacyStop = watchShellNotificationHandoff({}, connection);
    expect(listeners.size).toBe(0);
    legacyStop();

    // Modern shells notify on each transition into "connected" (including initial "connected") and swallow rejections.
    const notifyReady = vi.fn(async () => {
      throw new Error("old shell");
    });
    const stop = watchShellNotificationHandoff({ notifyReady }, connection);
    expect(notifyReady).not.toHaveBeenCalled();

    emitState("connected");
    emitState("connected");
    expect(notifyReady).toHaveBeenCalledTimes(1);

    emitState("reconnecting");
    emitState("connected");
    expect(notifyReady).toHaveBeenCalledTimes(2);

    stop();
    emitState("disconnected");
    emitState("connected");
    expect(notifyReady).toHaveBeenCalledTimes(2);

    // Immediate handoff when already connected at mount, carrying active foreground viewing target.
    const notifyReadyImmediate = vi.fn(async () => undefined);
    const stopImmediate = watchShellNotificationHandoff(
      { notifyReady: notifyReadyImmediate },
      connection,
      () => ({ viewingSessionId: "sess-active" }),
    );
    expect(notifyReadyImmediate).toHaveBeenCalledTimes(1);
    expect(notifyReadyImmediate).toHaveBeenCalledWith({ viewingSessionId: "sess-active" });
    stopImmediate();

    // Viewing target resolver distinguishes focused 1:1 sessions, group rooms, covered panels, and unfocused windows.
    expect(
      resolveShellHandoffViewingTarget({
        visibilityState: "visible",
        hasFocus: true,
        isMainViewCovered: () => false,
        sessionsById: () => ({
          "s-1": { id: "s-1", retainedBy: { mainView: 1 } },
          "s-2": { id: "s-2", retainedBy: {} },
        }),
      }),
    ).toEqual({ viewingSessionId: "s-1" });

    expect(
      resolveShellHandoffViewingTarget({
        visibilityState: "visible",
        hasFocus: true,
        isMainViewCovered: () => true,
        sessionsById: () => ({
          "s-1": { id: "s-1", retainedBy: { mainView: 1 } },
        }),
        groupStore: {
          store: {
            getSnapshot: () => ({ activeRoomId: "room-7", rooms: [{ roomId: "room-7" }] }),
          },
          isViewingRoom: (roomId) => roomId === "room-7",
        },
      }),
    ).toEqual({ viewingRoomId: "room-7" });

    expect(
      resolveShellHandoffViewingTarget({
        visibilityState: "visible",
        hasFocus: false,
        isMainViewCovered: () => false,
        sessionsById: () => ({ "s-1": { id: "s-1", retainedBy: { mainView: 1 } } }),
      }),
    ).toBeUndefined();

    // Media activity helper delegates safely to the shell preload bridge.
    const setMediaActivity = vi.fn();
    reportShellMediaActivity(
      "realtime-voice",
      true,
      fakeBrowserWindow({ __codexhostSetMediaActivity: setMediaActivity }),
    );
    expect(setMediaActivity).toHaveBeenCalledWith("realtime-voice", true);
    expect(() =>
      reportShellMediaActivity("realtime-voice", false, fakeBrowserWindow()),
    ).not.toThrow();
  });
});

describe("native shell notification driver", () => {
  it("maps shell permission and enabled state to NotificationState", async () => {
    const { bridge, setState } = fakeShellBridge({ enabled: true, permission: "granted" });
    const win = fakeBrowserWindow({
      isSecureContext: false,
      __codexhostNotifications: bridge,
    });
    expect(await notificationState(win)).toBe("on");

    setState({ enabled: false, permission: "granted" });
    expect(await notificationState(win)).toBe("off");

    setState({ enabled: true, permission: "prompt" });
    expect(await notificationState(win)).toBe("off");

    setState({ enabled: true, permission: "denied" });
    expect(await notificationState(win)).toBe("denied");

    setState({ enabled: false, permission: "unsupported" });
    expect(await notificationState(win)).toBe("unsupported");
  });

  it("enables, disables, and sends test notifications via shell bridge without touching Web Push", async () => {
    const { bridge, setState } = fakeShellBridge({ enabled: false, permission: "prompt" });
    const register = vi.fn();
    const unregister = vi.fn(async () => true);
    const getRegistrations = vi.fn(async () => [{ unregister }]);
    const getRegistration = vi.fn();
    const win = fakeBrowserWindow({
      __codexhostNotifications: bridge,
      PushManager: {},
      Notification: { permission: "granted" },
      navigator: {
        userAgent: "Mozilla/5.0",
        maxTouchPoints: 0,
        serviceWorker: { register, getRegistration, getRegistrations },
      },
    });

    ensureServiceWorker(win);
    resubmitNotifications(win);
    await Promise.resolve();
    expect(register).not.toHaveBeenCalled();
    expect(getRegistrations).toHaveBeenCalledTimes(1);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(getRegistration).not.toHaveBeenCalled();

    (bridge.requestPermission as ReturnType<typeof vi.fn>).mockResolvedValueOnce("denied");
    expect(await enableNotifications(win)).toBe("denied");
    expect(bridge.setEnabled).not.toHaveBeenCalled();

    setState({ enabled: false, permission: "granted" });
    (bridge.requestPermission as ReturnType<typeof vi.fn>).mockResolvedValueOnce("granted");
    expect(await enableNotifications(win)).toBe("on");
    expect(bridge.setEnabled).toHaveBeenCalledWith(true);

    expect(await sendTestNotification({ title: "Test", body: "Hello" }, win)).toBe(true);
    expect(bridge.send).toHaveBeenCalledWith({
      kind: "test",
      title: "Test",
      body: "Hello",
      tag: "codexhost-test",
    });

    expect(await disableNotifications(win)).toBe("off");
    expect(bridge.setEnabled).toHaveBeenLastCalledWith(false);
  });

  it("reads and updates desktop notification sound settings and degrades cleanly on older shells", async () => {
    const legacy = fakeShellBridge({ enabled: true, permission: "granted" });
    const legacyWin = fakeBrowserWindow({ __codexhostNotifications: legacy.bridge });
    expect(await notificationSoundConfig(legacyWin)).toBeUndefined();
    expect(await previewNotificationSound(undefined, legacyWin)).toBe(false);
    expect(await pickNotificationSoundFile(legacyWin)).toBeNull();

    const modern = fakeShellBridge({
      enabled: true,
      permission: "granted",
      soundSupported: true,
      sound: "chime",
      soundVolume: 55,
      customSoundPath: "/tmp/ping.wav",
    });
    modern.bridge.setSound = vi.fn(async (patch) => ({
      sound: patch.sound ?? "chime",
      soundVolume: patch.soundVolume ?? 55,
      customSoundPath:
        patch.customSoundPath !== undefined ? patch.customSoundPath : "/tmp/ping.wav",
    }));
    modern.bridge.previewSound = vi.fn(async () => true);
    modern.bridge.pickSoundFile = vi.fn(async () => "/tmp/custom.mp3");
    const modernWin = fakeBrowserWindow({ __codexhostNotifications: modern.bridge });

    expect(await notificationSoundConfig(modernWin)).toEqual({
      sound: "chime",
      soundVolume: 55,
      customSoundPath: "/tmp/ping.wav",
    });
    const builtinSounds = [
      { sound: "default", available: true },
      { sound: "classic", available: false },
      { sound: "Tink", available: true },
    ] as const;
    modern.setState({
      enabled: true,
      permission: "granted",
      soundSupported: true,
      sound: "Tink",
      builtinSounds,
    });
    expect(await notificationSoundConfig(modernWin)).toMatchObject({
      sound: "Tink",
      builtinSounds,
    });
    expect(await setNotificationSound({ sound: "Tink", soundVolume: 80 }, modernWin)).toEqual({
      sound: "Tink",
      soundVolume: 80,
      customSoundPath: "/tmp/ping.wav",
    });
    expect(await previewNotificationSound({ sound: "Tink" }, modernWin)).toBe(true);
    expect(await pickNotificationSoundFile(modernWin)).toBe("/tmp/custom.mp3");
  });

  it("suppresses native shell notifications only when focused on the same active session", () => {
    const viewing = (id: string) => id === "thread-1";

    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: true,
        sessionId: "thread-1",
        isSessionInMainView: viewing,
      }),
    ).toBe(false);

    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: true,
        sessionId: "thread-2",
        isSessionInMainView: viewing,
      }),
    ).toBe(true);

    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: false,
        sessionId: "thread-1",
        isSessionInMainView: viewing,
      }),
    ).toBe(true);

    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "hidden",
        hasFocus: true,
        sessionId: "thread-1",
        isSessionInMainView: viewing,
      }),
    ).toBe(true);

    expect(
      shouldDeliverShellNotification({
        enabled: false,
        permission: "granted",
        visibilityState: "hidden",
        hasFocus: false,
        sessionId: "thread-2",
        isSessionInMainView: viewing,
      }),
    ).toBe(false);

    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "denied",
        visibilityState: "hidden",
        hasFocus: false,
        sessionId: "thread-2",
        isSessionInMainView: viewing,
      }),
    ).toBe(false);
  });

  it("suppresses group notifications only when focused in foreground viewing that exact group room", () => {
    const viewingSession = (id: string) => id === "thread-1";
    const viewingRoom = (roomId: string) => roomId === "room-1";

    // Viewing the exact group room in foreground -> suppress.
    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: true,
        sessionId: "thread-1",
        roomId: "room-1",
        isSessionInMainView: viewingSession,
        isRoomInMainView: viewingRoom,
      }),
    ).toBe(false);

    // Viewing a different group room -> deliver.
    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: true,
        sessionId: "thread-1",
        roomId: "room-2",
        isSessionInMainView: viewingSession,
        isRoomInMainView: viewingRoom,
      }),
    ).toBe(true);

    // Viewing the member's 1:1 thread instead of the group room -> still deliver the group notification!
    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: true,
        sessionId: "thread-1",
        roomId: "room-1",
        isSessionInMainView: viewingSession,
        isRoomInMainView: () => false,
      }),
    ).toBe(true);

    // Unfocused or hidden window -> deliver even when active room matches.
    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: false,
        sessionId: "thread-1",
        roomId: "room-1",
        isSessionInMainView: viewingSession,
        isRoomInMainView: viewingRoom,
      }),
    ).toBe(true);
    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "hidden",
        hasFocus: true,
        sessionId: "thread-1",
        roomId: "room-1",
        isSessionInMainView: viewingSession,
        isRoomInMainView: viewingRoom,
      }),
    ).toBe(true);
  });
});

describe("browser Web Push blind spot fixes", () => {
  it("reports insecure on non-secure HTTP contexts before checking Push APIs or iOS install prompt", async () => {
    const lanDesktop = fakeBrowserWindow({ isSecureContext: false });
    expect(await notificationState(lanDesktop)).toBe("insecure");

    const lanIphone = fakeBrowserWindow({
      isSecureContext: false,
      navigator: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        maxTouchPoints: 5,
      },
    });
    expect(await notificationState(lanIphone)).toBe("insecure");
  });

  it("recognizes iPadOS desktop-mode UA as an iOS browser tab needing Home Screen install", async () => {
    const ipadDesktopTab = fakeBrowserWindow({
      isSecureContext: true,
      navigator: {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        maxTouchPoints: 5,
      },
    });
    expect(isIosBrowserTab(ipadDesktopTab)).toBe(true);
    expect(await notificationState(ipadDesktopTab)).toBe("needs-install");

    const ipadStandalone = fakeBrowserWindow({
      isSecureContext: true,
      navigator: {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        maxTouchPoints: 5,
        standalone: true,
      },
    });
    expect(isIosBrowserTab(ipadStandalone)).toBe(false);
    expect(await notificationState(ipadStandalone)).toBe("unsupported");

    const macDesktop = fakeBrowserWindow({
      isSecureContext: true,
      navigator: {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        maxTouchPoints: 0,
      },
    });
    expect(isIosBrowserTab(macDesktop)).toBe(false);
    expect(await notificationState(macDesktop)).toBe("unsupported");
  });
});

function bytesToUrlBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

describe("cross-host VAPID mismatch reconciliation", () => {
  afterEach(() => {
    delete (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__;
    vi.restoreAllMocks();
  });

  it("compares ArrayBuffer and Uint8Array VAPID keys byte-for-byte", () => {
    const keyA = new Uint8Array([1, 2, 3, 4, 5]);
    const keyB = new Uint8Array([1, 2, 3, 4, 6]);
    const shorter = new Uint8Array([1, 2, 3, 4]);
    expect(vapidKeysMatch(keyA.buffer, keyA)).toBe(true);
    expect(vapidKeysMatch(keyA.subarray(0), keyA)).toBe(true);
    expect(vapidKeysMatch(keyB.buffer, keyA)).toBe(false);
    expect(vapidKeysMatch(shorter.buffer, keyA)).toBe(false);
    expect(vapidKeysMatch(null, keyA)).toBe(false);
    expect(vapidKeysMatch(undefined, keyA)).toBe(false);
  });

  it("unsubscribes and re-subscribes when existing PushSubscription VAPID key mismatches active host", async () => {
    const hostAKey = new Uint8Array(65).fill(0xaa);
    const hostBKey = new Uint8Array(65).fill(0xbb);
    const hostBKeyB64 = bytesToUrlBase64(hostBKey);

    const oldUnsubscribe = vi.fn(async () => true);
    const oldSub = {
      endpoint: "https://push.example/old-host-a",
      options: { applicationServerKey: hostAKey.buffer },
      unsubscribe: oldUnsubscribe,
      toJSON: () => ({ endpoint: "https://push.example/old-host-a" }),
    };
    const newSub = {
      endpoint: "https://push.example/new-host-b",
      options: { applicationServerKey: hostBKey.buffer },
      unsubscribe: vi.fn(async () => true),
      toJSON: () => ({ endpoint: "https://push.example/new-host-b" }),
    };
    const subscribe = vi.fn(async () => newSub);
    const getSubscription = vi.fn(async () => oldSub);
    const reg = { pushManager: { getSubscription, subscribe } };

    const reported: Array<{ method: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("codexhost/pushConfig")) {
        reported.push({ method: "pushConfig", body: null });
        return new Response(
          JSON.stringify({
            result: { ok: true, value: { publicKey: hostBKeyB64, subscriptions: 0 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("codexhost/pushSubscribe")) {
        reported.push({ method: "pushSubscribe", body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ result: { ok: true, value: { subscribed: true } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__ = {
      hostId: "host-b",
    };

    const win = fakeBrowserWindow({
      PushManager: {},
      Notification: {
        permission: "granted",
        requestPermission: vi.fn(async () => "granted"),
      },
      navigator: {
        userAgent: "Mozilla/5.0",
        maxTouchPoints: 0,
        serviceWorker: {
          getRegistration: vi.fn(async () => reg),
          register: vi.fn(async () => reg),
          ready: Promise.resolve(reg),
        },
      },
    });

    // Existing subscription belongs to Host A -> notificationState under Relay v2 Host B reports "off".
    expect(await notificationState(win)).toBe("off");

    // Enabling reconciles by unsubscribing Host A's subscription and subscribing with Host B's VAPID key.
    expect(await enableNotifications(win)).toBe("on");
    expect(oldUnsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    const subArgs = (
      subscribe.mock.calls[0] as unknown as [{ applicationServerKey: Uint8Array }]
    )[0];
    expect(vapidKeysMatch(subArgs.applicationServerKey, hostBKey)).toBe(true);
    expect(reported.some((entry) => entry.method === "pushSubscribe")).toBe(true);

    // Matching subscription is reused without unsubscribing or re-subscribing.
    getSubscription.mockResolvedValue(newSub);
    expect(await notificationState(win)).toBe("on");
    expect(await enableNotifications(win)).toBe("on");
    expect(oldUnsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });
});
