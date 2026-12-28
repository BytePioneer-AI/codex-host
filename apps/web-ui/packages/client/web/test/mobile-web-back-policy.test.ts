import { describe, expect, it } from "vitest";
import {
  shouldEnableMobileWebBack,
  type MobileWebBackWindowLike,
} from "../src/mobile-web-back-policy.ts";

const ANDROID_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36";
const ANDROID_TABLET_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel Tablet Build/UQ1A.240205.004; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Safari/537.36";
const IOS_SHELL_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function makeWindow(overrides: Partial<MobileWebBackWindowLike> = {}): MobileWebBackWindowLike {
  return {
    location: { protocol: "https:" },
    navigator: { userAgent: ANDROID_WEBVIEW_UA },
    ...overrides,
  };
}

describe("shouldEnableMobileWebBack", () => {
  it("enables mobile back guard for mobile browsers and PWAs", () => {
    expect(shouldEnableMobileWebBack(makeWindow(), true)).toBe(true);
    expect(
      shouldEnableMobileWebBack(
        makeWindow({
          location: { protocol: "http:" },
          navigator: { userAgent: IOS_SHELL_UA },
        }),
        true,
      ),
    ).toBe(true);
  });

  it("enables mobile back guard inside the Android native WebView shell", () => {
    expect(
      shouldEnableMobileWebBack(
        makeWindow({
          __CODEXHOST_NATIVE_SHELL__: true,
          __codexhostAndroidHostSwitcher: {},
          __codexhostMobileHostSwitcher: {},
          navigator: { userAgent: ANDROID_WEBVIEW_UA },
        }),
        true,
      ),
    ).toBe(true);

    expect(
      shouldEnableMobileWebBack(
        makeWindow({
          __CODEXHOST_NATIVE_SHELL__: true,
          navigator: { userAgent: ANDROID_TABLET_WEBVIEW_UA },
        }),
        true,
      ),
    ).toBe(true);
  });

  it("keeps mobile back guard disabled inside the iOS native shell even with the Android switcher alias", () => {
    expect(
      shouldEnableMobileWebBack(
        makeWindow({
          __CODEXHOST_NATIVE_SHELL__: true,
          __codexhostMobileHostSwitcher: {},
          __codexhostAndroidHostSwitcher: {},
          navigator: { userAgent: IOS_SHELL_UA },
        }),
        true,
      ),
    ).toBe(false);
  });

  it("keeps mobile back guard disabled on desktop browsers and desktop shells", () => {
    expect(
      shouldEnableMobileWebBack(makeWindow({ navigator: { userAgent: DESKTOP_UA } }), false),
    ).toBe(false);

    expect(
      shouldEnableMobileWebBack(
        makeWindow({
          __CODEXHOST_DESKTOP_SHELL__: true,
          __CODEXHOST_NATIVE_SHELL__: true,
          navigator: { userAgent: ANDROID_WEBVIEW_UA },
        }),
        true,
      ),
    ).toBe(false);

    expect(
      shouldEnableMobileWebBack(
        makeWindow({
          __CODEXHOST_ELECTRON_SHELL__: true,
          __CODEXHOST_NATIVE_SHELL__: true,
          navigator: { userAgent: ANDROID_WEBVIEW_UA },
        }),
        true,
      ),
    ).toBe(false);

    expect(shouldEnableMobileWebBack(makeWindow({ dshDesktop: {} }), true)).toBe(false);

    expect(shouldEnableMobileWebBack(makeWindow({ dshDesktopBoot: {} }), true)).toBe(false);
  });

  it("returns false for null window or non-http(s) protocols", () => {
    expect(shouldEnableMobileWebBack(null, true)).toBe(false);
    expect(shouldEnableMobileWebBack(makeWindow({ location: { protocol: "file:" } }), true)).toBe(
      false,
    );
  });
});
