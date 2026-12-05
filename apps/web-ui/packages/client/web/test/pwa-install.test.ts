import { describe, expect, it } from "vitest";
import { PwaInstall, pwaInstallGuide } from "../src/pwa-install.ts";

function fakeBrowserWindow(options: {
  isSecureContext: boolean;
  userAgent: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  displayModeStandalone?: boolean;
}): Window {
  const listeners = new Map<string, Set<EventListener>>();
  const mediaListeners = new Set<() => void>();
  const mediaQueryList = {
    matches: options.displayModeStandalone ?? false,
    addEventListener: (_type: string, listener: () => void) => {
      mediaListeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      mediaListeners.delete(listener);
    },
  };
  return {
    isSecureContext: options.isSecureContext,
    navigator: {
      userAgent: options.userAgent,
      maxTouchPoints: options.maxTouchPoints ?? 0,
      ...(options.standalone === undefined ? {} : { standalone: options.standalone }),
    },
    matchMedia: () => mediaQueryList,
    addEventListener: (type: string, listener: EventListener) => {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent: (event: Event) => {
      for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event);
      return true;
    },
  } as unknown as Window;
}

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const CHROME_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const MAC_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36";

describe("pwaInstallGuide", () => {
  it("returns ios for iPhone and iPadOS Safari even on non-secure HTTP LAN origins", () => {
    expect(
      pwaInstallGuide(
        fakeBrowserWindow({
          isSecureContext: false,
          userAgent: IPHONE_UA,
          maxTouchPoints: 5,
        }),
      ),
    ).toBe("ios");

    expect(
      pwaInstallGuide(
        fakeBrowserWindow({
          isSecureContext: false,
          userAgent: IPAD_DESKTOP_UA,
          maxTouchPoints: 5,
        }),
      ),
    ).toBe("ios");
  });

  it("keeps insecure guide for non-iOS browsers on plain HTTP origins", () => {
    for (const userAgent of [CHROME_DESKTOP_UA, MAC_SAFARI_UA, ANDROID_CHROME_UA]) {
      expect(
        pwaInstallGuide(
          fakeBrowserWindow({
            isSecureContext: false,
            userAgent,
            maxTouchPoints: 0,
          }),
        ),
      ).toBe("insecure");
    }
  });

  it("selects platform guides normally on secure origins", () => {
    expect(
      pwaInstallGuide(
        fakeBrowserWindow({ isSecureContext: true, userAgent: IPHONE_UA, maxTouchPoints: 5 }),
      ),
    ).toBe("ios");
    expect(
      pwaInstallGuide(fakeBrowserWindow({ isSecureContext: true, userAgent: ANDROID_CHROME_UA })),
    ).toBe("android");
    expect(
      pwaInstallGuide(fakeBrowserWindow({ isSecureContext: true, userAgent: MAC_SAFARI_UA })),
    ).toBe("safari");
    expect(
      pwaInstallGuide(fakeBrowserWindow({ isSecureContext: true, userAgent: CHROME_DESKTOP_UA })),
    ).toBe("browser");
  });
});

describe("PwaInstall", () => {
  it("records secureContext alongside guide and detects iOS standalone mode over HTTP", () => {
    const httpIos = new PwaInstall(
      fakeBrowserWindow({
        isSecureContext: false,
        userAgent: IPHONE_UA,
        maxTouchPoints: 5,
      }),
    );
    expect(httpIos.guide).toBe("ios");
    expect(httpIos.secureContext).toBe(false);
    expect(httpIos.store.getSnapshot()).toBe("manual");
    httpIos.dispose();

    const httpIosStandalone = new PwaInstall(
      fakeBrowserWindow({
        isSecureContext: false,
        userAgent: IPHONE_UA,
        maxTouchPoints: 5,
        standalone: true,
      }),
    );
    expect(httpIosStandalone.guide).toBe("ios");
    expect(httpIosStandalone.secureContext).toBe(false);
    expect(httpIosStandalone.store.getSnapshot()).toBe("installed");
    httpIosStandalone.dispose();
  });

  it("ignores beforeinstallprompt on non-secure origins", () => {
    const win = fakeBrowserWindow({
      isSecureContext: false,
      userAgent: CHROME_DESKTOP_UA,
    });
    const install = new PwaInstall(win);
    const promptEvent = Object.assign(new Event("beforeinstallprompt"), {
      prompt: async () => undefined,
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    });
    win.dispatchEvent(promptEvent);
    expect(install.store.getSnapshot()).toBe("manual");
    install.dispose();
  });
});
