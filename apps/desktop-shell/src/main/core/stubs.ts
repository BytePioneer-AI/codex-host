import {
  DEFAULT_NOTIFICATION_SOUND,
  DEFAULT_NOTIFICATION_SOUND_VOLUME,
  NOTIFICATION_SOUND_PRESETS,
  type ExtensionWindowManager,
  type NativeDownloadController,
  type NativeNotificationController,
  type NativeOcclusionBridge,
  type NativeSidebarController,
  type NativeSidebarCookieImportController,
  type NativeTrayAndMenuController,
  type NotificationMode,
  type NotificationPermissionState,
  type NotificationSoundConfig,
  type NotificationSoundPatch,
  type NotificationSoundPreset,
  type NotificationStatePayload,
} from "../../shared/contracts.js";

/**
 * Safe degraded stubs used when Track B / Track D implementations are not injected.
 * Every stub enforces deterministic, non-crashing defaults.
 */
export function createFallbackSidebarController(): NativeSidebarController {
  return {
    async ensure() {
      throw new Error("Sidebar browser is not available in this build");
    },
    async navigate() {
      throw new Error("Sidebar browser is not available in this build");
    },
    async setBounds() {
      throw new Error("Sidebar browser is not available in this build");
    },
    async navAction() {
      throw new Error("Sidebar browser is not available in this build");
    },
    async close() {
      // no-op
    },
    closeAll() {
      // no-op
    },
    setZoomFactor() {
      // no-op
    },
  };
}

export function createFallbackSidebarCookieImportController(): NativeSidebarCookieImportController {
  return {
    async listSources() {
      const platform =
        process.platform === "darwin" ||
        process.platform === "win32" ||
        process.platform === "linux"
          ? process.platform
          : "other";
      return { platform, sources: [] };
    },
    async listSites() {
      throw new Error("Sidebar browser cookie import is not available in this build");
    },
    async importSites() {
      throw new Error("Sidebar browser cookie import is not available in this build");
    },
    async cancel() {
      // no-op
    },
    async listImported() {
      return [];
    },
    async removeImportedSite() {
      return [];
    },
    async findOffer() {
      return null;
    },
  };
}

export function createFallbackDownloadController(): NativeDownloadController {
  return {
    async start() {
      throw new Error("Native download controller is not available in this build");
    },
    cancel() {
      return false;
    },
    async reveal() {
      throw new Error("Native download controller is not available in this build");
    },
    cancelAll() {
      // no-op
    },
  };
}

export function createFallbackNotificationController(): NativeNotificationController {
  let enabled = false;
  let mode: NotificationMode = "banner";
  let sound: NotificationSoundPreset = DEFAULT_NOTIFICATION_SOUND;
  let soundVolume = DEFAULT_NOTIFICATION_SOUND_VOLUME;
  let customSoundPath: string | null = null;
  const presets = new Set<string>(NOTIFICATION_SOUND_PRESETS);

  return {
    async getState(): Promise<NotificationStatePayload> {
      return {
        enabled,
        permission: "unsupported",
        mode,
        badgeSupported: false,
        soundSupported: false,
        sound,
        soundVolume,
        customSoundPath,
      };
    },
    async requestPermission(): Promise<NotificationPermissionState> {
      return "unsupported";
    },
    async setEnabled(next: boolean): Promise<boolean> {
      enabled = Boolean(next);
      return enabled;
    },
    async setMode(next: NotificationMode): Promise<NotificationMode> {
      mode = next === "badge" || next === "both" ? next : "banner";
      return mode;
    },
    async setSound(patch: NotificationSoundPatch): Promise<NotificationSoundConfig> {
      if (patch.sound !== undefined && presets.has(patch.sound)) sound = patch.sound;
      if (typeof patch.soundVolume === "number" && Number.isFinite(patch.soundVolume)) {
        soundVolume = Math.max(0, Math.min(100, Math.round(patch.soundVolume)));
      }
      if (patch.customSoundPath !== undefined) customSoundPath = patch.customSoundPath;
      return { sound, soundVolume, customSoundPath };
    },
    async previewSound(): Promise<boolean> {
      return false;
    },
    async pickSoundFile(): Promise<string | null> {
      return null;
    },
    async setBadgeCount(): Promise<boolean> {
      return false;
    },
    async setLiveActivityEnabled(): Promise<boolean> {
      return false;
    },
    async updateLiveActivity(): Promise<void> {
      // no-op
    },
    async send(): Promise<boolean> {
      return false;
    },
    async openSettings(): Promise<void> {
      throw new Error("System notification settings cannot be opened on this platform");
    },
    takePendingClick() {
      return null;
    },
    dispose() {
      // no-op
    },
  };
}

export function createFallbackTrayAndMenuController(): NativeTrayAndMenuController {
  return {
    ensureTray() {
      // no-op
    },
    setTrayVisible() {
      // no-op
    },
    updateTrayMenu() {
      // no-op
    },
    setBadgeCount() {
      // no-op
    },
    setShortcutRecording() {
      // no-op
    },
    showPageMenu() {
      // no-op
    },
    dispose() {
      // no-op
    },
  };
}

export function createFallbackOcclusionBridge(): NativeOcclusionBridge {
  return {
    isOccluded() {
      return false;
    },
    observe() {
      return () => {
        // no-op
      };
    },
  };
}

export function createFallbackExtensionWindowManager(): ExtensionWindowManager {
  return {
    async open() {
      throw new Error("Extension floating windows are not available in this build");
    },
    async close() {
      // no-op
    },
    closeAll() {
      // no-op
    },
  };
}
