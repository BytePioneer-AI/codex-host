/** Real scaled content thumbnail for Artifacts gallery cards (document Markdown, diagram SVG/Mermaid, offline web iframe). */
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import { MarkdownText, type MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import { buildArtifactMarkdownLabels } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { readIsDarkTheme, subscribeIsDarkTheme } from "../viewer/diagram-utils.ts";
import {
  getCachedArtifactThumbnail,
  loadArtifactThumbnail,
  type ArtifactThumbnailPayload,
} from "./artifact-thumbnail-cache.ts";
import css from "./ArtifactMiniPaper.module.css";

const WEB_VIEWPORT_WIDTH = 1280;
const WEB_VIEWPORT_HEIGHT = 800;
const DOC_VIEWPORT_WIDTH = 660;

const FALLBACK_MARKDOWN_LABELS: MarkdownLabels = {
  code: { copyLabel: "", copiedLabel: "" },
  footnotes: "",
};

export interface ArtifactMiniPaperProps {
  readonly artifactId?: string | undefined;
  readonly version?: number | undefined;
  readonly entryPath?: string | undefined;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly excerpt: string;
  readonly t?: ArtifactsTranslate | undefined;
}

export function stripDuplicateTitlePrefix(excerpt: string, title: string): string {
  const trimmed = excerpt.trim();
  const cleanTitle = title.trim();
  if (trimmed.length === 0 || cleanTitle.length === 0) return trimmed;
  const normalizedTitle = cleanTitle.replace(/^#+\s*/u, "").trim();
  if (normalizedTitle.length === 0) return trimmed;
  const candidate = trimmed.replace(/^#+\s*/u, "");
  if (candidate.toLowerCase().startsWith(normalizedTitle.toLowerCase())) {
    const rest = candidate
      .slice(normalizedTitle.length)
      .replace(/^[\s:：\-–—·|•]+/u, "")
      .trim();
    return rest;
  }
  return trimmed;
}

export function sanitizeWebExcerpt(excerpt: string): string {
  const trimmed = excerpt.trim();
  if (trimmed.length === 0) return "";
  const withoutCss = trimmed
    .replace(
      /(?:^|\s)(?::?root|html|body|\*|@[a-z-]+|[.#]?[a-zA-Z_-][\w-]*(?:\s*,\s*[.#]?[a-zA-Z_-][\w-]*)*)\s*\{[^}]*(?:\}|$)/gu,
      " ",
    )
    .replace(/\s+/gu, " ")
    .trim();
  if (withoutCss.length === 0 || /(?:^|\s)--[a-z0-9-]+\s*:/iu.test(withoutCss)) {
    return "";
  }
  return withoutCss;
}

export const ArtifactMiniPaper = memo(function ArtifactMiniPaper({
  artifactId,
  version,
  entryPath,
  kind,
  title,
  excerpt,
  t,
}: ArtifactMiniPaperProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [dark, setDark] = useState(readIsDarkTheme);
  const [inView, setInView] = useState(false);
  const [hasEnteredView, setHasEnteredView] = useState(false);
  const [boxWidth, setBoxWidth] = useState(320);

  const canLoadLive =
    artifactId !== undefined &&
    artifactId.length > 0 &&
    version !== undefined &&
    version >= 1 &&
    entryPath !== undefined &&
    entryPath.length > 0;

  const syncCached = canLoadLive
    ? getCachedArtifactThumbnail({ artifactId, version, kind, entryPath, dark })
    : null;

  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly payload: ArtifactThumbnailPayload;
  } | null>(null);

  const currentKey = canLoadLive
    ? `${artifactId}:v${String(version)}:${kind}:${entryPath}:${dark ? "dark" : "light"}`
    : "";

  const payload =
    syncCached ?? (loaded !== null && loaded.key === currentKey ? loaded.payload : null);

  useEffect(() => subscribeIsDarkTheme(setDark), []);

  useEffect(() => {
    const el = rootRef.current;
    if (el === null) return;
    if (typeof ResizeObserver !== "undefined") {
      const measure = () => {
        if (el.clientWidth > 0) setBoxWidth(el.clientWidth);
      };
      measure();
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (el === null || typeof IntersectionObserver === "undefined") {
      setInView(true);
      setHasEnteredView(true);
      return undefined;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        const visible = latest?.isIntersecting ?? false;
        setInView(visible);
        if (visible) setHasEnteredView(true);
      },
      { rootMargin: "240px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!canLoadLive || !hasEnteredView || payload !== null) return;
    let active = true;
    void loadArtifactThumbnail({ artifactId, version, kind, entryPath, dark }).then((next) => {
      if (!active || next === null) return;
      setLoaded({ key: currentKey, payload: next });
    });
    return () => {
      active = false;
    };
  }, [
    artifactId,
    canLoadLive,
    currentKey,
    dark,
    entryPath,
    hasEnteredView,
    kind,
    payload,
    version,
  ]);

  const markdownLabels = useMemo(
    () => (t !== undefined ? buildArtifactMarkdownLabels(t) : FALLBACK_MARKDOWN_LABELS),
    [t],
  );

  const fallbackLead = useMemo(() => {
    const base = kind === "web" ? sanitizeWebExcerpt(excerpt) : excerpt;
    return stripDuplicateTitlePrefix(base, title);
  }, [excerpt, kind, title]);

  const docScale = Math.min(1, Math.max(0.2, boxWidth / DOC_VIEWPORT_WIDTH));
  const webScale = Math.min(1, Math.max(0.15, boxWidth / WEB_VIEWPORT_WIDTH));

  const docCanvasStyle = useMemo(
    () => ({ "--artifact-thumb-scale": String(docScale) }) as CSSProperties,
    [docScale],
  );
  const webCanvasStyle = useMemo(
    () => ({ "--artifact-thumb-scale": String(webScale) }) as CSSProperties,
    [webScale],
  );

  return (
    <div
      ref={rootRef}
      className={clsx(css.preview, kind === "diagram" && css.diagramSurface)}
      aria-hidden="true"
    >
      {payload?.kind === "document" ? (
        <div className={css.docViewport}>
          <div className={css.docCanvas} style={docCanvasStyle}>
            <MarkdownText text={payload.markdown} streaming={false} labels={markdownLabels} />
          </div>
        </div>
      ) : payload?.kind === "diagram" ? (
        <div className={css.diagramViewport}>
          <img
            src={payload.image.src}
            alt=""
            className={css.diagramImage}
            width={payload.image.width}
            height={payload.image.height}
            decoding="async"
          />
        </div>
      ) : payload?.kind === "web" ? (
        inView ? (
          <div className={css.webViewport}>
            <iframe
              key={`${artifactId ?? ""}:${String(version ?? 0)}:${dark ? "dark" : "light"}`}
              className={css.webFrame}
              style={webCanvasStyle}
              width={WEB_VIEWPORT_WIDTH}
              height={WEB_VIEWPORT_HEIGHT}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={payload.srcDoc}
              title=""
              tabIndex={-1}
              scrolling="no"
            />
          </div>
        ) : (
          <div className={css.fallbackSheet}>
            <div className={css.fallbackTitle}>{title}</div>
          </div>
        )
      ) : (
        <div className={css.fallbackSheet}>
          <div className={css.fallbackTitle}>{title}</div>
          {fallbackLead.length > 0 && <p className={css.fallbackExcerpt}>{fallbackLead}</p>}
        </div>
      )}
    </div>
  );
});
