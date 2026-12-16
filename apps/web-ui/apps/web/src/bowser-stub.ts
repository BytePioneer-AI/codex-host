/**
 * Minimal native User-Agent platform classifier replacing the 33.5 KB `bowser` package.
 * Matches the `bowser.parse(ua).platform.type` contract used for coarse-pointer / touch guards.
 */

export type PlatformType = "mobile" | "tablet" | "desktop";

export interface ParsedUserAgent {
  readonly platform: { readonly type: PlatformType };
  readonly os: { readonly name: string };
  readonly browser: { readonly name: string };
}

function detectPlatformType(ua: string): PlatformType {
  if (/iPad|Tablet|PlayBook|Silk/iu.test(ua)) return "tablet";
  // iPadOS desktop-class Safari reports Macintosh with multi-touch points.
  if (
    /Macintosh/u.test(ua) &&
    typeof navigator !== "undefined" &&
    typeof navigator.maxTouchPoints === "number" &&
    navigator.maxTouchPoints > 1
  ) {
    return "tablet";
  }
  if (/Android/u.test(ua)) {
    return /Mobile/u.test(ua) ? "mobile" : "tablet";
  }
  if (/iPhone|iPod|Windows Phone|IEMobile|Opera Mini|Mobile/iu.test(ua)) {
    return "mobile";
  }
  return "desktop";
}

function detectOsName(ua: string): string {
  if (/iPhone|iPad|iPod/u.test(ua)) return "iOS";
  if (/Android/u.test(ua)) return "Android";
  if (/Macintosh|Mac OS X/u.test(ua)) return "macOS";
  if (/Windows/u.test(ua)) return "Windows";
  if (/Linux/u.test(ua)) return "Linux";
  return "";
}

function detectBrowserName(ua: string): string {
  if (/Edg\//u.test(ua)) return "Microsoft Edge";
  if (/Chrome\//u.test(ua) && !/Chromium/u.test(ua)) return "Chrome";
  if (/Firefox\//u.test(ua)) return "Firefox";
  if (/Safari\//u.test(ua) && !/Chrome\//u.test(ua)) return "Safari";
  return "";
}

export function parse(ua: string): ParsedUserAgent {
  const source = typeof ua === "string" ? ua : "";
  return {
    platform: { type: detectPlatformType(source) },
    os: { name: detectOsName(source) },
    browser: { name: detectBrowserName(source) },
  };
}

export function getParser(ua: string) {
  const parsed = parse(ua);
  return {
    getPlatformType: () => parsed.platform.type,
    getOSName: () => parsed.os.name,
    getBrowserName: () => parsed.browser.name,
    getResult: () => parsed,
  };
}

export default { parse, getParser };
