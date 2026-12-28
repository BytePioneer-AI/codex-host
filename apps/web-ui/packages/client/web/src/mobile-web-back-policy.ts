import { isNativeShell } from "@deepseek-ai/dsh-client-ui-codexhost/src/client/shell-notifications.ts";
import { isMobileDevice } from "@deepseek-ai/dsh-client-ui-primitives";

export interface MobileWebBackWindowLike {
  readonly location: { readonly protocol: string };
  readonly navigator?: { readonly userAgent?: string };
  readonly dshDesktop?: unknown;
  readonly dshDesktopBoot?: unknown;
  readonly __CODEXHOST_DESKTOP_SHELL__?: unknown;
  readonly __CODEXHOST_ELECTRON_SHELL__?: unknown;
  readonly __CODEXHOST_NATIVE_SHELL__?: unknown;
  readonly __codexhostMobileNotifications?: unknown;
  readonly __codexhostMobileHostSwitcher?: unknown;
  readonly __codexhostAndroidHostSwitcher?: unknown;
}

function isAndroidNativeShell(browser: MobileWebBackWindowLike): boolean {
  if (
    browser.__CODEXHOST_DESKTOP_SHELL__ === true ||
    browser.__CODEXHOST_ELECTRON_SHELL__ === true
  ) {
    return false;
  }
  const userAgent = browser.navigator?.userAgent ?? "";
  return isNativeShell(browser as unknown as Window) && /\bAndroid\b/i.test(userAgent);
}

/**
 * Enable the single-sentinel history back guard on mobile Web/PWA and inside
 * the Android WebView shell (`SessionWebActivity` delegates Back to
 * `WebView.goBack()` while history can go back, and calls `finish()` once back
 * at the base entry). Desktop shells and the iOS native shell remain excluded.
 */
export function shouldEnableMobileWebBack(
  browser: MobileWebBackWindowLike | null,
  mobileDevice: boolean = isMobileDevice(),
): boolean {
  if (browser === null) return false;
  if ("dshDesktop" in browser || "dshDesktopBoot" in browser) return false;
  if (!/^https?:$/u.test(browser.location.protocol)) return false;
  if (!mobileDevice) return false;
  return !isNativeShell(browser as unknown as Window) || isAndroidNativeShell(browser);
}
