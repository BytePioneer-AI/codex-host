/**
 * Site marks for well-known external link hosts. {@link LinkIconMedium} renders one in
 * the leading glyph seat, so a familiar destination leads with its own mark
 * instead of the generic globe. The minimal SVG path table (CC0-1.0) lives in
 * `./site-glyph-paths.ts` and loads lazily only when a rendered link actually
 * matches a known host suffix; each mark takes the link's `currentColor`.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import type { SiteGlyphKey } from "./site-glyph-paths.ts";

type SiteGlyphPathsModule = typeof import("./site-glyph-paths.ts");

let loadedPaths: SiteGlyphPathsModule["SITE_GLYPH_PATHS"] | undefined;
let pathsPromise: Promise<SiteGlyphPathsModule["SITE_GLYPH_PATHS"]> | undefined;
let pathsLoadCount = 0;
const pathsListeners = new Set<() => void>();

function notifySiteGlyphPathsLoaded(): void {
  for (const listener of pathsListeners) listener();
}

/**
 * Subscribe to lazy site-glyph path table load completion (`useSyncExternalStore` contract).
 * @param listener - Invoked once `site-glyph-paths.ts` resolves.
 * @returns An unsubscribe function.
 */
export function subscribeSiteGlyphPathsLoaded(listener: () => void): () => void {
  pathsListeners.add(listener);
  return () => {
    pathsListeners.delete(listener);
  };
}

/** Opaque monotonic counter incremented when `site-glyph-paths.ts` resolves. */
export function siteGlyphPathsLoadCount(): number {
  return pathsLoadCount;
}

/** Whether `site-glyph-paths.ts` has already resolved. */
export function isSiteGlyphPathsLoaded(): boolean {
  return loadedPaths !== undefined;
}

/**
 * Load the minimal site-glyph SVG path map once on demand.
 * Transient dynamic-import failures clear the in-flight promise so a later
 * render can retry cleanly.
 * @returns The resolved site-glyph path map.
 */
export function loadSiteGlyphPaths(): Promise<SiteGlyphPathsModule["SITE_GLYPH_PATHS"]> {
  if (loadedPaths !== undefined) return Promise.resolve(loadedPaths);
  if (pathsPromise !== undefined) return pathsPromise;
  pathsPromise = import("./site-glyph-paths.ts").then(
    (mod) => {
      loadedPaths = mod.SITE_GLYPH_PATHS;
      pathsLoadCount += 1;
      notifySiteGlyphPathsLoaded();
      return mod.SITE_GLYPH_PATHS;
    },
    (error) => {
      pathsPromise = undefined;
      throw error;
    },
  );
  return pathsPromise;
}

/**
 * Host suffix to site mark key, covering the developer sites the transcript
 * usually cites plus the mainstream search, video, social, shopping, and
 * reference sites a general audience links. A host matches a suffix when it
 * equals it or is a subdomain of it, and the longest matching suffix wins, so
 * `weixin.qq.com` keeps WeChat while `qq.com` keeps QQ and `gist.github.com`
 * needs no entry of its own.
 */
const SITE_HOSTS: Readonly<Record<string, SiteGlyphKey>> = {
  "github.com": "github",
  "github.io": "github",
  "raw.githubusercontent.com": "github",
  "gitlab.com": "gitlab",
  "npmjs.com": "npm",
  "pypi.org": "pypi",
  "stackoverflow.com": "stackoverflow",
  "developer.mozilla.org": "mdnwebdocs",
  "wikipedia.org": "wikipedia",
  "news.ycombinator.com": "ycombinator",
  "youtube.com": "youtube",
  "youtu.be": "youtube",
  "x.com": "x",
  "twitter.com": "x",
  "bilibili.com": "bilibili",
  "zhihu.com": "zhihu",
  "juejin.cn": "juejin",
  "csdn.net": "csdn",
  "google.com": "google",
  "baidu.com": "baidu",
  "duckduckgo.com": "duckduckgo",
  "tiktok.com": "tiktok",
  "netflix.com": "netflix",
  "spotify.com": "spotify",
  "facebook.com": "facebook",
  "instagram.com": "instagram",
  "reddit.com": "reddit",
  "telegram.org": "telegram",
  "t.me": "telegram",
  "weixin.qq.com": "wechat",
  "qq.com": "qq",
  "whatsapp.com": "whatsapp",
  "wa.me": "whatsapp",
  "weibo.com": "sinaweibo",
  "taobao.com": "taobao",
  "aliexpress.com": "aliexpress",
  "ebay.com": "ebay",
  "quora.com": "quora",
  "v2ex.com": "v2ex",
  "apple.com": "apple",
};

/**
 * Resolve the mark key named by an external destination.
 * @param href - The link destination; only an absolute http(s) URL can name a host.
 * @returns The matched site mark key, or undefined when the host is unknown or not http(s).
 */
function siteIconKey(href: string): SiteGlyphKey | undefined {
  let host: string;
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    host = url.hostname.toLowerCase();
  } catch {
    // Not an absolute URL: nothing here can name a host.
    return undefined;
  }
  let match: SiteGlyphKey | undefined;
  let matched = 0;
  for (const [suffix, key] of Object.entries(SITE_HOSTS)) {
    if ((host === suffix || host.endsWith(`.${suffix}`)) && suffix.length > matched) {
      match = key;
      matched = suffix.length;
    }
  }
  return match;
}

function renderSiteSvg(
  pathData: string,
  size: number,
  className: string | undefined,
): ReactElement {
  return (
    // Simple Icons fill their 24-unit box edge to edge; the -2 inset leaves the
    // same ~8% margin the 20-unit ic_ds_* glyphs draw inside their own box.
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="-2 -2 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path d={pathData} fill="currentColor" />
    </svg>
  );
}

function LazySiteGlyph({
  iconKey,
  size,
  className,
  fallback,
}: {
  readonly iconKey: SiteGlyphKey;
  readonly size: number;
  readonly className?: string | undefined;
  readonly fallback?: ReactElement | undefined;
}): ReactElement {
  useSyncExternalStore(
    subscribeSiteGlyphPathsLoaded,
    siteGlyphPathsLoadCount,
    siteGlyphPathsLoadCount,
  );

  useEffect(() => {
    if (loadedPaths !== undefined) return;
    void loadSiteGlyphPaths().catch(() => {});
  }, []);

  if (loadedPaths !== undefined) {
    return renderSiteSvg(loadedPaths[iconKey], size, className);
  }

  return (
    fallback ?? (
      <svg
        width={size}
        height={size}
        className={className}
        viewBox="-2 -2 28 28"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden
        data-site-glyph-pending=""
      />
    )
  );
}

/** Props for {@link siteGlyph}: the destination plus the shared icon sizing seat. */
interface SiteGlyphProps {
  /** The link destination; only an absolute http(s) URL can name a host. */
  href: string | undefined;
  /** Square edge in px. */
  size: number;
  /** Extra class for layout placement. */
  className?: string | undefined;
  /** Optional fallback rendered while the lazy path map chunk resolves. */
  fallback?: ReactElement | undefined;
}

/**
 * Render the site mark for a known external destination.
 * @param props - The destination and the icon sizing seat.
 * @returns The site's mark riding currentColor, or undefined for an unknown site.
 */
export function siteGlyph({
  href,
  size,
  className,
  fallback,
}: SiteGlyphProps): ReactElement | undefined {
  const iconKey = href === undefined ? undefined : siteIconKey(href);
  if (iconKey === undefined) return undefined;
  if (loadedPaths !== undefined) {
    return renderSiteSvg(loadedPaths[iconKey], size, className);
  }
  return <LazySiteGlyph iconKey={iconKey} size={size} className={className} fallback={fallback} />;
}
