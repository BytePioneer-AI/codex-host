import type { Context } from "@deepseek-ai/cordis";
import "../styles/fonts.css";
import "../styles/base.css";
import "../styles/corner-shape.css";
import "../styles/design-platform.css";
import "../styles/focus.css";
import "../styles/onboarding.css";
import "../styles/scrollbar.css";
import "../styles/gradient-shadow-text.css";
import "../styles/shiki.css";

function isWindowsBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData?.platform;
  if (typeof uaPlatform === "string" && uaPlatform.length > 0) {
    return /^win/iu.test(uaPlatform);
  }
  return /^win/iu.test(navigator.platform) || /windows/iu.test(navigator.userAgent);
}

/**
 * Global theme stylesheets are statically imported above so Vite bundles,
 * minifies, and deduplicates them into static CSS assets rather than embedding
 * raw CSS strings inside the JavaScript entry chunk.
 * @param _ctx - Owning plugin context.
 */
export function installThemeStyles(_ctx: Context): void {
  // Stamp `data-platform="win32"` on plain Windows Web sessions when no native
  // host shell already set a platform marker so Windows typography and scrollbar
  // rules apply identically across Web and Desktop WebView2.
  if (
    typeof document !== "undefined" &&
    !document.documentElement.hasAttribute("data-platform") &&
    isWindowsBrowser()
  ) {
    document.documentElement.setAttribute("data-platform", "win32");
  }
}
