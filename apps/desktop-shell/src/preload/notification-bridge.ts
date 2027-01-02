/**
 * Self-contained Main-World installer for `window.__codexhostNotifications`.
 * Kept free of module-level runtime references so it can be serialized via
 * `.toString()` into `webFrame.executeJavaScript(...)`.
 */

import { BUILTIN_NOTIFICATION_SOUNDS } from "../shared/contracts.js";

export type NotificationBridgeInvoke = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export interface NotificationBridgeWindow {
  CustomEvent: typeof CustomEvent;
  dispatchEvent(event: Event): boolean;
  [key: string]: unknown;
}

export function installNotificationBridge(
  win: NotificationBridgeWindow,
  invoke: NotificationBridgeInvoke,
  builtinSounds: readonly string[] = BUILTIN_NOTIFICATION_SOUNDS,
): void {
  const notificationClickListeners = new Set<(payload: Record<string, string>) => void>();
  let pendingNotificationClick: Record<string, string> | null = null;
  const normalizePermission = (v: unknown) =>
    v === "granted" || v === "denied" || v === "prompt" || v === "unsupported" ? v : "unsupported";
  const normalizeMode = (v: unknown) => (v === "badge" || v === "both" ? v : "banner");
  const isBuiltin = (v: unknown): v is string => typeof v === "string" && builtinSounds.includes(v);
  const normalizeSound = (v: unknown) =>
    v === "none" || v === "custom" || isBuiltin(v) ? v : "default";
  const normalizeSoundVolume = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 70;
  };
  const normalizeSoundPath = (v: unknown) =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
  const normalizeSoundConfig = (raw: unknown) => {
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    return {
      sound: normalizeSound(record?.sound),
      soundVolume: normalizeSoundVolume(record?.soundVolume),
      customSoundPath: normalizeSoundPath(record?.customSoundPath),
    };
  };
  const sanitizeSoundPatch = (raw: unknown) => {
    const patch: Record<string, unknown> = {};
    if (!raw || typeof raw !== "object") return patch;
    const record = raw as Record<string, unknown>;
    if (record.sound !== undefined) patch.sound = normalizeSound(record.sound);
    if (record.soundVolume !== undefined) {
      patch.soundVolume = normalizeSoundVolume(record.soundVolume);
    }
    if (record.customSoundPath !== undefined) {
      patch.customSoundPath =
        record.customSoundPath === null ? null : normalizeSoundPath(record.customSoundPath);
    }
    return patch;
  };

  const dispatchNotificationClick = (payload: unknown) => {
    const normalized: Record<string, string> = {};
    if (payload && typeof payload === "object") {
      const p = payload as { sessionId?: unknown; roomId?: unknown };
      if (typeof p.sessionId === "string" && p.sessionId.length > 0)
        normalized.sessionId = p.sessionId;
      if (typeof p.roomId === "string" && p.roomId.length > 0) normalized.roomId = p.roomId;
    }
    try {
      win.dispatchEvent(
        new win.CustomEvent("codexhost://notification-click", { detail: normalized }),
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

  win.__codexhostDispatchNotificationClick = dispatchNotificationClick;
  const takeNotificationClick = async () => {
    if (notificationClickListeners.size === 0) return;
    try {
      const payload = await invoke("notification_take_click");
      if (payload) dispatchNotificationClick(payload);
    } catch {}
  };
  win.__codexhostTakeNotificationClick = takeNotificationClick;
  win.__codexhostNotifications = Object.freeze({
    getState: async (includeSounds = false) => {
      const raw = (await invoke(
        "notification_get_state",
        includeSounds === true ? { includeSounds: true } : undefined,
      )) as Record<string, unknown> | null;
      return {
        enabled: Boolean(raw?.enabled),
        permission: normalizePermission(raw?.permission),
        mode: normalizeMode(raw?.mode),
        badgeSupported: raw?.badgeSupported === true,
        soundSupported: raw?.soundSupported === true,
        ...(Array.isArray(raw?.builtinSounds)
          ? {
              builtinSounds: raw.builtinSounds
                .filter((option) => isBuiltin(option?.sound))
                .map(({ sound, available }) => ({ sound, available: available === true })),
            }
          : {}),
        sound: normalizeSound(raw?.sound),
        soundVolume: normalizeSoundVolume(raw?.soundVolume),
        customSoundPath: normalizeSoundPath(raw?.customSoundPath),
        ...(raw?.liveActivitySupported === true
          ? {
              liveActivitySupported: true,
              liveActivityEnabled: raw?.liveActivityEnabled !== false,
              liveActivitySystemEnabled: raw?.liveActivitySystemEnabled === true,
            }
          : {}),
      };
    },
    requestPermission: async () =>
      normalizePermission(await invoke("notification_request_permission")),
    setEnabled: async (enabled: boolean) =>
      Boolean(await invoke("notification_set_enabled", { enabled: Boolean(enabled) })),
    setMode: async (mode: string) =>
      normalizeMode(await invoke("notification_set_mode", { mode: normalizeMode(mode) })),
    setSound: async (patch: Record<string, unknown>) =>
      normalizeSoundConfig(
        await invoke("notification_set_sound", { patch: sanitizeSoundPatch(patch) }),
      ),
    previewSound: async (override?: Record<string, unknown>) =>
      Boolean(
        await invoke(
          "notification_preview_sound",
          override !== undefined ? { patch: sanitizeSoundPatch(override) } : undefined,
        ),
      ),
    pickSoundFile: async () => normalizeSoundPath(await invoke("notification_pick_sound_file")),
    setBadgeCount: async (count: number, sessions?: unknown) => {
      const value = Math.floor(Number(count));
      return Boolean(
        await invoke("notification_set_badge_count", {
          count: Number.isFinite(value) && value > 0 ? value : 0,
          ...(Array.isArray(sessions) ? { sessions } : {}),
        }),
      );
    },
    setLiveActivityEnabled: async (enabled: boolean) =>
      Boolean(
        await invoke("notification_set_live_activity_enabled", { enabled: Boolean(enabled) }),
      ),
    updateLiveActivity: async (state: Record<string, unknown>) => {
      const record = state && typeof state === "object" ? state : {};
      const runningCount = Math.floor(Number(record.runningCount));
      const pendingCount = Math.floor(Number(record.pendingCount));
      await invoke("notification_update_live_activity", {
        state: {
          phase: typeof record.phase === "string" ? record.phase : "idle",
          runningCount: Number.isFinite(runningCount) && runningCount > 0 ? runningCount : 0,
          pendingCount: Number.isFinite(pendingCount) && pendingCount > 0 ? pendingCount : 0,
          ...(typeof record.title === "string" ? { title: record.title } : {}),
          ...(typeof record.subtitle === "string" ? { subtitle: record.subtitle } : {}),
          ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
          ...(typeof record.roomId === "string" ? { roomId: record.roomId } : {}),
          ...(typeof record.hostId === "string" ? { hostId: record.hostId } : {}),
          ...(typeof record.hostName === "string" ? { hostName: record.hostName } : {}),
        },
      });
    },
    send: async (payload: Record<string, unknown>) =>
      Boolean(
        await invoke("notification_send", {
          payload: {
            title: String(payload?.title ?? ""),
            body: String(payload?.body ?? ""),
            eventId: typeof payload?.eventId === "string" ? payload.eventId : null,
            tag: typeof payload?.tag === "string" ? payload.tag : null,
            sessionId: typeof payload?.sessionId === "string" ? payload.sessionId : null,
            roomId: typeof payload?.roomId === "string" ? payload.roomId : null,
            kind: typeof payload?.kind === "string" ? payload.kind : null,
          },
        }),
      ),
    notifyReady: async (handoff?: { viewingSessionId?: unknown; viewingRoomId?: unknown }) => {
      const viewingSessionId =
        typeof handoff?.viewingSessionId === "string" && handoff.viewingSessionId.trim().length > 0
          ? handoff.viewingSessionId.trim()
          : null;
      const viewingRoomId =
        typeof handoff?.viewingRoomId === "string" && handoff.viewingRoomId.trim().length > 0
          ? handoff.viewingRoomId.trim()
          : null;
      await invoke(
        "notification_stream_handoff",
        viewingSessionId !== null || viewingRoomId !== null
          ? { viewingSessionId, viewingRoomId }
          : undefined,
      );
    },
    onClick: (listener: (payload: Record<string, string>) => void) => {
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
}
