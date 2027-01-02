/** Real scaled content thumbnail for Artifacts gallery cards across all 5 artifact kinds. */
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  DocumentTextIcon,
  GalleryIcon,
  PresentationGraphIcon,
  TableIcon,
} from "@solar-icons/react/linear";
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import {
  BrowserWindowIcon,
  PdfFileIcon,
  MarkdownText,
  UiIcon,
  type MarkdownLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  artifactFormatExtensionBadge,
  buildArtifactMarkdownLabels,
  formatArtifactBytes,
} from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { classifyDocumentEntry } from "../viewer/artifact-binary-reader.ts";
import { readIsDarkTheme, subscribeIsDarkTheme } from "../viewer/diagram-utils.ts";
import { classifyDataEntry, isSpreadsheetFormat } from "../viewer/structured-data-parser.ts";
import {
  getCachedArtifactThumbnail,
  loadArtifactThumbnail,
  type ArtifactThumbnailPayload,
} from "./artifact-thumbnail-cache.ts";
import css from "./ArtifactMiniPaper.module.css";

const WEB_VIEWPORT_WIDTH = 1280;
const WEB_VIEWPORT_HEIGHT = 800;
const DOC_VIEWPORT_WIDTH = 660;
const COMPACT_WEB_THUMBNAIL_MAX_PX = 640;
const COARSE_POINTER_MEDIA = "(pointer: coarse)";
const COMPACT_VIEWPORT_MEDIA = `(max-width: ${String(COMPACT_WEB_THUMBNAIL_MAX_PX - 1)}px)`;

export function shouldUseLightweightWebThumbnail(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof window === "undefined") return false;
  if (window.innerWidth > 0 && window.innerWidth < COMPACT_WEB_THUMBNAIL_MAX_PX) {
    return true;
  }
  return (
    typeof window.matchMedia === "function" &&
    (window.matchMedia(COARSE_POINTER_MEDIA).matches ||
      window.matchMedia(COMPACT_VIEWPORT_MEDIA).matches)
  );
}

const lightweightWebListeners = new Set<() => void>();
let detachLightweightWebMedia: (() => void) | null = null;

function notifyLightweightWebListeners(): void {
  for (const listener of [...lightweightWebListeners]) {
    listener();
  }
}

function attachLightweightWebMedia(): () => void {
  if (typeof window === "undefined") return () => {};
  const cleanups: Array<() => void> = [];
  window.addEventListener("resize", notifyLightweightWebListeners);
  cleanups.push(() => window.removeEventListener("resize", notifyLightweightWebListeners));

  if (typeof window.matchMedia === "function") {
    for (const query of [COARSE_POINTER_MEDIA, COMPACT_VIEWPORT_MEDIA]) {
      const mql = window.matchMedia(query);
      if (typeof mql?.addEventListener === "function") {
        mql.addEventListener("change", notifyLightweightWebListeners);
        cleanups.push(() => mql.removeEventListener("change", notifyLightweightWebListeners));
      } else if (typeof mql?.addListener === "function") {
        mql.addListener(notifyLightweightWebListeners);
        cleanups.push(() => mql.removeListener(notifyLightweightWebListeners));
      }
    }
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

/** Shared viewport/pointer subscription so auto lightweight web mode tracks window resizes. */
export function subscribeLightweightWebThumbnail(listener: () => void): () => void {
  lightweightWebListeners.add(listener);
  if (detachLightweightWebMedia === null) {
    detachLightweightWebMedia = attachLightweightWebMedia();
  }
  return () => {
    lightweightWebListeners.delete(listener);
    if (lightweightWebListeners.size === 0 && detachLightweightWebMedia !== null) {
      detachLightweightWebMedia();
      detachLightweightWebMedia = null;
    }
  };
}

const noopSubscribe = (): (() => void) => () => {};
const getAutoLightweightWebSnapshot = (): boolean => shouldUseLightweightWebThumbnail();
const getServerLightweightWebSnapshot = (): boolean => false;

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
  readonly totalBytes?: number | undefined;
  readonly lightweightWebPreview?: boolean | undefined;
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

function looksLikeBinaryExcerpt(text: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("%PDF-") || trimmed.startsWith("PK\u0003\u0004")) return true;
  for (let i = 0; i < Math.min(trimmed.length, 64); i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code === 0 || (code < 9 && code !== 0) || (code > 13 && code < 32)) return true;
  }
  return false;
}

function extractFileName(entryPath?: string): string {
  if (!entryPath) return "";
  const clean = entryPath.trim().split(/[?#]/u, 1)[0] ?? "";
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return lastSlash === -1 ? clean : clean.slice(lastSlash + 1);
}

function resolveImmediatePayload(
  kind: ArtifactKind,
  entryPath: string | undefined,
): ArtifactThumbnailPayload | null {
  if (!entryPath) return null;
  if (kind === "document") {
    const docFormat = classifyDocumentEntry(entryPath);
    if (docFormat !== "markdown") {
      return {
        kind: "document_binary",
        format: docFormat,
        fileName: extractFileName(entryPath),
      };
    }
  }
  if (kind === "data") {
    const dataFormat = classifyDataEntry(entryPath);
    if (isSpreadsheetFormat(dataFormat)) {
      return {
        kind: "data_spreadsheet",
        format: dataFormat,
        fileName: extractFileName(entryPath),
      };
    }
  }
  return null;
}

export const ArtifactMiniPaper = memo(function ArtifactMiniPaper({
  artifactId,
  version,
  entryPath,
  kind,
  title,
  excerpt,
  totalBytes,
  lightweightWebPreview,
  t,
}: ArtifactMiniPaperProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [dark, setDark] = useState(readIsDarkTheme);
  const [inView, setInView] = useState(false);
  const [hasEnteredView, setHasEnteredView] = useState(false);
  const [boxWidth, setBoxWidth] = useState(320);

  const autoLightweightWeb = useSyncExternalStore(
    kind === "web" && lightweightWebPreview === undefined
      ? subscribeLightweightWebThumbnail
      : noopSubscribe,
    getAutoLightweightWebSnapshot,
    getServerLightweightWebSnapshot,
  );
  const useLightweightWeb = kind === "web" && (lightweightWebPreview ?? autoLightweightWeb);

  const immediatePayload = useMemo(
    () => resolveImmediatePayload(kind, entryPath),
    [entryPath, kind],
  );

  const canLoadLive =
    !useLightweightWeb &&
    immediatePayload === null &&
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
    immediatePayload ??
    syncCached ??
    (loaded !== null && loaded.key === currentKey ? loaded.payload : null);

  useEffect(() => subscribeIsDarkTheme(setDark), []);

  useEffect(() => {
    if (!canLoadLive) return undefined;
    const el = rootRef.current;
    if (el === null) return undefined;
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
  }, [canLoadLive]);

  useEffect(() => {
    if (!canLoadLive) return undefined;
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
  }, [canLoadLive]);

  useEffect(() => {
    if (!canLoadLive || !hasEnteredView || payload !== null) return;
    const controller = new AbortController();
    void loadArtifactThumbnail({
      artifactId,
      version,
      kind,
      entryPath,
      dark,
      signal: controller.signal,
    }).then((next) => {
      if (controller.signal.aborted || next === null) return;
      setLoaded({ key: currentKey, payload: next });
    });
    return () => {
      controller.abort();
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
    if (looksLikeBinaryExcerpt(excerpt)) return "";
    const base = kind === "web" ? sanitizeWebExcerpt(excerpt) : excerpt;
    return stripDuplicateTitlePrefix(base, title);
  }, [excerpt, kind, title]);

  const formattedSize =
    totalBytes !== undefined && totalBytes > 0 ? formatArtifactBytes(totalBytes) : null;
  const entryFileName = useMemo(() => extractFileName(entryPath) || "index.html", [entryPath]);
  const webFormatLabel = useMemo(
    () => (entryPath ? artifactFormatExtensionBadge(entryPath) : null) ?? "HTML",
    [entryPath],
  );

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
      className={clsx(
        css.preview,
        kind === "diagram" && css.diagramSurface,
        kind === "image" && css.imageSurface,
      )}
      aria-hidden="true"
    >
      {useLightweightWeb ? (
        <div className={css.webLightViewport} data-lightweight-web-preview="">
          <div className={css.webLightWindow}>
            <div className={css.webLightChrome}>
              <span className={css.webLightDots}>
                <span className={css.webLightDot} />
                <span className={css.webLightDot} />
                <span className={css.webLightDot} />
              </span>
              <span className={css.webLightAddress}>{entryFileName}</span>
            </div>
            <div className={css.webLightBody}>
              <div className={css.webLightMeta}>
                <span className={clsx(css.formatPill, css.formatPillWeb)}>
                  <UiIcon icon={BrowserWindowIcon} size={11} />
                  <span>{webFormatLabel}</span>
                </span>
                {formattedSize !== null && <span className={css.metaSize}>{formattedSize}</span>}
              </div>
              <div className={css.webLightTitle}>{title}</div>
              {fallbackLead.length > 0 && <p className={css.webLightExcerpt}>{fallbackLead}</p>}
            </div>
          </div>
        </div>
      ) : payload?.kind === "document" ? (
        <div className={css.docViewport}>
          <div className={css.docCanvas} style={docCanvasStyle}>
            <MarkdownText text={payload.markdown} streaming={false} labels={markdownLabels} />
          </div>
        </div>
      ) : payload?.kind === "document_binary" ? (
        <div className={css.binaryDocViewport} data-binary-doc={payload.format}>
          {payload.format === "pptx" ? (
            <div className={css.slideMock}>
              <div className={css.slideMockHeader}>
                <span className={clsx(css.formatPill, css.formatPillPptx)}>
                  <UiIcon icon={PresentationGraphIcon} size={11} />
                  <span>PPTX</span>
                </span>
                {formattedSize !== null && <span className={css.metaSize}>{formattedSize}</span>}
              </div>
              <div className={css.slideMockTitle}>{title}</div>
              <div className={css.slideMockGrid}>
                <div className={css.slideMockLines}>
                  <span className={css.mockLineLg} />
                  <span className={css.mockLineMd} />
                  <span className={css.mockLineSm} />
                </div>
                <div className={css.slideMockVisual} />
              </div>
              <div className={css.binaryFooter}>{payload.fileName}</div>
            </div>
          ) : (
            <div className={css.pageMock}>
              <div className={css.pageMockHeader}>
                <span
                  className={clsx(
                    css.formatPill,
                    payload.format === "pdf" ? css.formatPillPdf : css.formatPillDocx,
                  )}
                >
                  <UiIcon
                    icon={payload.format === "pdf" ? PdfFileIcon : DocumentTextIcon}
                    size={11}
                  />
                  <span>{payload.format.toUpperCase()}</span>
                </span>
                {formattedSize !== null && <span className={css.metaSize}>{formattedSize}</span>}
              </div>
              <div className={css.pageMockTitle}>{title}</div>
              <div className={css.pageMockLines}>
                <span className={css.mockLineFull} />
                <span className={css.mockLineLg} />
                <span className={css.mockLineMd} />
                <span className={css.mockLineSm} />
              </div>
              <div className={css.binaryFooter}>{payload.fileName}</div>
            </div>
          )}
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
      ) : payload?.kind === "image" ? (
        <div className={css.imageViewport}>
          <img src={payload.objectUrl} alt="" className={css.imagePhoto} decoding="async" />
        </div>
      ) : payload?.kind === "data_table" ? (
        <div className={css.dataTableViewport}>
          <div className={css.dataMiniHeader}>
            <span className={clsx(css.formatPill, css.formatPillData)}>
              <UiIcon icon={TableIcon} size={11} />
              <span>{payload.format.toUpperCase()}</span>
            </span>
            <span className={css.metaSize}>
              {payload.totalRows} × {payload.totalCols}
            </span>
          </div>
          <div className={css.miniTable}>
            <div className={css.miniTableHead}>
              {payload.headers.map((header, idx) => (
                <span key={idx} className={css.miniTableHeadCell}>
                  {header}
                </span>
              ))}
            </div>
            {payload.rows.map((row, rIdx) => (
              <div key={rIdx} className={css.miniTableRow}>
                {payload.headers.map((_, cIdx) => (
                  <span key={cIdx} className={css.miniTableCell}>
                    {row[cIdx] ?? ""}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : payload?.kind === "data_tree" ? (
        <div className={css.dataTreeViewport}>
          <div className={css.dataMiniHeader}>
            <span className={clsx(css.formatPill, css.formatPillData)}>
              <span>{payload.format.toUpperCase()}</span>
            </span>
            <span className={css.metaSize}>{payload.rootSummary}</span>
          </div>
          <div className={css.miniKvList}>
            {payload.entries.map((entry, idx) => (
              <div key={idx} className={css.miniKvRow}>
                <span className={css.miniKvKey}>{entry.key}</span>
                <span
                  className={clsx(
                    css.miniKvVal,
                    entry.valueType === "number" && css.miniKvNumber,
                    entry.valueType === "boolean" && css.miniKvBool,
                    entry.valueType === "container" && css.miniKvContainer,
                  )}
                >
                  {entry.value}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : payload?.kind === "data_spreadsheet" ? (
        <div className={css.spreadsheetViewport}>
          <div className={css.spreadsheetSheet}>
            <div className={css.dataMiniHeader}>
              <span className={clsx(css.formatPill, css.formatPillData)}>
                <UiIcon icon={TableIcon} size={11} />
                <span>{payload.format.toUpperCase()}</span>
              </span>
              {formattedSize !== null && <span className={css.metaSize}>{formattedSize}</span>}
            </div>
            <div className={css.spreadsheetGrid}>
              <span className={css.sheetHeadCell} />
              <span className={css.sheetHeadCell} />
              <span className={css.sheetHeadCell} />
              <span className={css.sheetCell} />
              <span className={css.sheetCellAccent} />
              <span className={css.sheetCell} />
              <span className={css.sheetCellAccent} />
              <span className={css.sheetCell} />
              <span className={css.sheetCell} />
              <span className={css.sheetCell} />
              <span className={css.sheetCell} />
              <span className={css.sheetCellAccent} />
            </div>
            <div className={css.binaryFooter}>{payload.fileName}</div>
          </div>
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
      ) : kind === "image" ? (
        <div className={css.imagePlaceholder}>
          <UiIcon icon={GalleryIcon} size={22} />
        </div>
      ) : (
        <div className={css.fallbackSheet}>
          <div className={css.fallbackTitle}>{title}</div>
          {fallbackLead.length > 0 && <p className={css.fallbackExcerpt}>{fallbackLead}</p>}
        </div>
      )}
    </div>
  );
});
