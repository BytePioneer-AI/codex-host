import type {
  ExtensionWindowManager,
  NativeDownloadController,
  NativeNotificationController,
  NativeOcclusionBridge,
  NativeSidebarController,
  NativeSidebarCookieImportController,
  NativeTrayAndMenuController,
  NotificationMode,
  NotificationPermissionState,
  NotificationStatePayload,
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

  return {
    async getState(): Promise<NotificationStatePayload> {
      return {
        enabled,
        permission: "unsupported",
        mode,
        badgeSupported: false,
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
    async setBadgeCount(): Promise<boolean> {
      return false;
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
