/** Image artifact viewer: zoom viewport, 3-mode backdrop, download, annotate pins, and Slider/Side/Overlay compare. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  AddIcon,
  ChatRoundPlusIcon,
  Columns2Icon,
  DownloadIcon,
  Grid2x2Icon,
  LayersIcon,
  LinkSquareIcon,
  MaximizeIcon,
  MinusIcon,
  MoonIcon,
  MoveHorizontalIcon,
  SunIcon,
} from "@solar-icons/react/linear";
import {
  ARTIFACTS_READ_FILE_METHOD,
  type ArtifactCommentAnchor,
  type ArtifactCommentRecord,
  type ArtifactReadFileResult,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Skeleton,
  SlidingTabs,
  Tooltip,
  UiIcon,
  saveExportedBlob,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  FIT_WIDTH,
  MAX_FIXED_ZOOM,
  MIN_FIXED_ZOOM,
  ZOOM_STEP,
  ZoomViewport,
  type ZoomLabels,
  type ZoomPreference,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/zoom";
import { formatArtifactBytes } from "../artifact-format.ts";
import { callArtifactsRpc, normalizeHostId, readArtifactFile } from "../artifacts-api.ts";
import { canOpenArtifactLocally, triggerArtifactLocalOpen } from "../artifacts-api-extra.ts";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import {
  ArtifactAnnotationPins,
  type PendingPinComposer,
} from "../annotations/ArtifactAnnotationPins.tsx";
import {
  getCachedArtifactImageBytes,
  setCachedArtifactImageBytes,
} from "../library/artifact-thumbnail-cache.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import { decodeArtifactFileBytes } from "./web-sandbox.ts";
import css from "./ArtifactImageView.module.css";

export type ImageBackdrop = "light" | "checker" | "dark";
export type ImageCompareMode = "slider" | "side" | "overlay";

export const IMAGE_ZOOM_MIN = MIN_FIXED_ZOOM;
export const IMAGE_ZOOM_MAX = MAX_FIXED_ZOOM;

const IMAGE_CHUNK_BYTES = 1024 * 1024;
const MAX_IMAGE_CHUNKS = 32;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

export interface ArtifactImageViewProps {
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly version: number;
  readonly entryPath: string;
  readonly mediaType?: string | undefined;
  readonly bytes?: Uint8Array | ArrayBuffer | undefined;
  readonly mode: ArtifactViewerMode;
  readonly compareFromVersion?: number | undefined;
  readonly compareToVersion?: number | undefined;
  readonly hostId?: string | undefined;
  readonly isDeleted?: boolean | undefined;
  readonly comments?: readonly ArtifactCommentRecord[] | undefined;
  readonly selectedCommentId?: string | null | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
  readonly onCreateComment?:
    ((anchor: ArtifactCommentAnchor, body: string) => Promise<void>) | undefined;
  readonly onCreateAndSendComment?:
    ((anchor: ArtifactCommentAnchor, body: string) => Promise<void>) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t?: ArtifactsTranslate | undefined;
}

interface LoadedImageAsset {
  readonly url: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mediaType: string;
  readonly byteLength: number;
}

interface NaturalSize {
  readonly width: number;
  readonly height: number;
}

export function clampSplitPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(0, Math.min(100, value));
}

export function clampOverlayOpacity(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(0, Math.min(100, value));
}

export function clampImageZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(IMAGE_ZOOM_MIN, Math.min(IMAGE_ZOOM_MAX, value));
}

export function inferImageMediaType(entryPath: string, mediaType?: string): string {
  const normalizedMedia = mediaType?.trim().toLowerCase();
  if (normalizedMedia && normalizedMedia.startsWith("image/")) {
    return normalizedMedia;
  }
  const lowerPath = entryPath.trim().toLowerCase();
  for (const [ext, mime] of Object.entries(IMAGE_MIME_BY_EXT)) {
    if (lowerPath.endsWith(ext)) return mime;
  }
  return "image/png";
}

export function isImageArtifactPath(entryPath: string, mediaType?: string): boolean {
  const normalizedMedia = mediaType?.trim().toLowerCase();
  if (normalizedMedia?.startsWith("image/") && !normalizedMedia.includes("svg")) {
    return true;
  }
  const lowerPath = entryPath.trim().toLowerCase();
  return (
    lowerPath.endsWith(".png") ||
    lowerPath.endsWith(".jpg") ||
    lowerPath.endsWith(".jpeg") ||
    lowerPath.endsWith(".webp") ||
    lowerPath.endsWith(".gif")
  );
}

export function formatImageDimensionsBadge(
  width: number | null,
  height: number | null,
  byteLength: number | null,
): string {
  const parts: string[] = [];
  if (
    width !== null &&
    height !== null &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    parts.push(`${Math.round(width)} × ${Math.round(height)}`);
  }
  if (byteLength !== null && Number.isFinite(byteLength) && byteLength >= 0) {
    parts.push(formatArtifactBytes(byteLength));
  }
  return parts.join(" · ");
}

export function concatByteChunks(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function toOwnedBytes(input: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (input instanceof ArrayBuffer) {
    const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
    copy.set(new Uint8Array(input));
    return copy;
  }
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

async function fetchFullArtifactImageBytes(params: {
  readonly artifactId: string;
  readonly version: number;
  readonly path: string;
  readonly hostId?: string | undefined;
  readonly mediaType?: string | undefined;
  readonly signal: AbortSignal;
}): Promise<{
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mediaType: string;
  readonly truncated: boolean;
}> {
  const first = await readArtifactFile(params.artifactId, {
    version: params.version,
    path: params.path,
    hostId: params.hostId,
    signal: params.signal,
  });
  const chunks: Uint8Array[] = [decodeArtifactFileBytes(first)];
  let loadedBytes = chunks[0]!.byteLength;
  const resolvedMedia = inferImageMediaType(params.path, first.mediaType || params.mediaType);

  let truncated = first.truncated;
  const hostId = normalizeHostId(params.hostId);
  for (let step = 1; truncated && step < MAX_IMAGE_CHUNKS; step += 1) {
    if (params.signal.aborted) break;
    const next = await callArtifactsRpc<ArtifactReadFileResult>(
      ARTIFACTS_READ_FILE_METHOD,
      {
        artifactId: params.artifactId,
        version: params.version,
        path: params.path,
        encoding: "base64",
        offset: loadedBytes,
        limit: IMAGE_CHUNK_BYTES,
        ...(hostId !== undefined ? { hostId } : {}),
      },
      params.signal,
    );
    const decoded = decodeArtifactFileBytes(next);
    if (decoded.byteLength === 0) break;
    chunks.push(decoded);
    loadedBytes += decoded.byteLength;
    truncated = next.truncated && loadedBytes < next.byteLength;
  }

  return {
    bytes: chunks.length === 1 ? toOwnedBytes(chunks[0]!) : concatByteChunks(chunks),
    mediaType: resolvedMedia,
    truncated,
  };
}

async function resolveFullArtifactImageBytes(params: {
  readonly artifactId: string;
  readonly version: number;
  readonly path: string;
  readonly hostId?: string | undefined;
  readonly mediaType?: string | undefined;
  readonly signal: AbortSignal;
}): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly mediaType: string }> {
  const cached = getCachedArtifactImageBytes({
    artifactId: params.artifactId,
    version: params.version,
    path: params.path,
    hostId: params.hostId,
  });
  if (cached !== null) {
    return { bytes: cached.bytes, mediaType: cached.mediaType };
  }
  const fetched = await fetchFullArtifactImageBytes(params);
  if (!params.signal.aborted && !fetched.truncated) {
    setCachedArtifactImageBytes({
      artifactId: params.artifactId,
      version: params.version,
      path: params.path,
      hostId: params.hostId,
      bytes: fetched.bytes,
      mediaType: fetched.mediaType,
      truncated: fetched.truncated,
    });
  }
  return { bytes: fetched.bytes, mediaType: fetched.mediaType };
}

function createImageAsset(bytes: Uint8Array<ArrayBuffer>, mediaType: string): LoadedImageAsset {
  const blob = new Blob([bytes], { type: mediaType });
  return {
    url: URL.createObjectURL(blob),
    bytes,
    mediaType,
    byteLength: bytes.byteLength,
  };
}

function isZhLocale(): boolean {
  if (typeof document !== "undefined") {
    const lang = document.documentElement.lang.toLowerCase();
    if (lang.startsWith("zh")) return true;
    if (lang.startsWith("en")) return false;
  }
  if (typeof navigator !== "undefined") {
    return navigator.language.toLowerCase().startsWith("zh");
  }
  return true;
}

function buildImageDownloadName(title: string | undefined, entryPath: string): string {
  const baseName = entryPath.split("/").pop()?.trim() || "image.png";
  const extMatch = /\.([a-z0-9]{2,5})$/iu.exec(baseName);
  const ext = extMatch?.[1]?.toLowerCase() ?? "png";
  const stemRaw = (title?.trim() || baseName.replace(/\.[^.]+$/u, ""))
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  const stem = stemRaw.length > 0 ? stemRaw.slice(0, 80) : "artifact-image";
  return `${stem}.${ext}`;
}

function backdropClass(backdrop: ImageBackdrop): string {
  switch (backdrop) {
    case "light":
      return css.backdropLight;
    case "dark":
      return css.backdropDark;
    case "checker":
    default:
      return css.backdropChecker;
  }
}

export function ArtifactImageView({
  artifactId,
  title,
  version,
  entryPath,
  mediaType,
  bytes,
  mode,
  compareFromVersion,
  compareToVersion,
  hostId,
  isDeleted = false,
  comments = [],
  selectedCommentId,
  onSelectComment,
  onCreateComment,
  onCreateAndSendComment,
  onNotify,
  t,
}: ArtifactImageViewProps): ReactNode {
  const zh = useMemo(isZhLocale, []);
  const copy = useMemo(
    () => ({
      fit: t ? t("markdown.mermaid.fit") : zh ? "适合" : "Fit",
      zoomIn: t ? t("markdown.mermaid.zoomIn") : zh ? "放大" : "Zoom in",
      zoomOut: t ? t("markdown.mermaid.zoomOut") : zh ? "缩小" : "Zoom out",
      zoomControls: t ? t("diagram.zoomControls") : zh ? "图片缩放控制" : "Image zoom controls",
      zoomMenu: t ? t("diagram.zoomMenu") : zh ? "缩放比例" : "Zoom level",
      download: zh ? "下载原图" : "Download",
      openLocal: t ? t("action.openLocal") : zh ? "本地打开" : "Open locally",
      openLocalTooltip: zh ? "用系统默认应用打开" : "Open with default app",
      openedLocal: t ? t("toast.openedLocal") : zh ? "已用默认应用打开" : "Opened with default app",
      revealedLocal: t ? t("toast.revealedLocal") : zh ? "已在文件夹中显示" : "Revealed in folder",
      openLocalFailed: t
        ? t("toast.openLocalFailed")
        : zh
          ? "本机打开失败"
          : "Could not open locally",
      exported: t ? t("toast.exported") : zh ? "已开始导出" : "Export started",
      exportFailed: t ? t("toast.exportFailed") : zh ? "导出失败" : "Export failed",
      loadFailed: zh ? "无法加载图片内容。" : "Failed to load image.",
      noPrevious: t
        ? t("diff.noPrevious")
        : zh
          ? "v1 为初始版本，暂无更早版本可对比。"
          : "No previous version to compare.",
      backdropLight: zh ? "净白瓷底" : "Light backdrop",
      backdropChecker: zh ? "透明棋盘底" : "Checkerboard backdrop",
      backdropDark: zh ? "深邃暗底" : "Dark backdrop",
      backdropGroupAria: zh ? "图片底板切换" : "Image backdrop",
      compareSlider: zh ? "滑杆对比" : "Slider",
      compareSide: zh ? "并排对比" : "Side by side",
      compareOverlay: zh ? "叠层透明" : "Overlay",
      compareLayoutAria: t ? t("compare.layoutAria") : zh ? "图片对比模式" : "Image compare mode",
      sliderAria: t
        ? t("compare.sliderAria")
        : zh
          ? "拖动分隔线对比图片"
          : "Drag to compare images",
      opacityAria: zh ? "新版叠层透明度" : "Overlay opacity",
      annotateMode: t ? t("annotations.mode") : zh ? "批注" : "Annotate",
      annotateHint: t
        ? t("annotations.clickDiagramHint")
        : zh
          ? "点击图片任意位置落下批注点"
          : "Click anywhere on the image to place a pin",
      versionLabel: (v: number) => (t ? t("version.label", { version: v }) : `v${v}`),
      pointLabel: (x: number, y: number) =>
        t ? t("annotations.diagramPoint", { x, y }) : `(${x}%, ${y}%)`,
    }),
    [t, zh],
  );

  const [backdrop, setBackdrop] = useState<ImageBackdrop>("checker");
  const [zoomPreference, setZoomPreference] = useState<ZoomPreference>(FIT_WIDTH);
  const [renderZoom, setRenderZoom] = useState(1);
  const [naturalSize, setNaturalSize] = useState<NaturalSize | null>(null);
  const [asset, setAsset] = useState<LoadedImageAsset | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<PendingPinComposer | null>(null);
  const [submittingPin, setSubmittingPin] = useState(false);

  // Compare state
  const [compareMode, setCompareMode] = useState<ImageCompareMode>("slider");
  const [compareFromAsset, setCompareFromAsset] = useState<LoadedImageAsset | null>(null);
  const [compareToAsset, setCompareToAsset] = useState<LoadedImageAsset | null>(null);
  const [compareFromSize, setCompareFromSize] = useState<NaturalSize | null>(null);
  const [compareToSize, setCompareToSize] = useState<NaturalSize | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const [overlayOpacity, setOverlayOpacity] = useState(50);
  const [draggingSplit, setDraggingSplit] = useState(false);

  const sliderStageRef = useRef<HTMLDivElement | null>(null);
  const sliderHandleRef = useRef<HTMLDivElement | null>(null);
  const dragRectRef = useRef<{ readonly left: number; readonly width: number } | null>(null);
  const liveSplitRef = useRef(50);
  const rafIdRef = useRef<number | null>(null);
  const zoomAbortRef = useRef<AbortController | null>(null);
  if (zoomAbortRef.current === null) {
    zoomAbortRef.current = new AbortController();
  }

  useEffect(
    () => () => {
      zoomAbortRef.current?.abort();
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
    },
    [],
  );

  const isCompareValid =
    mode === "compare" &&
    compareFromVersion !== undefined &&
    compareToVersion !== undefined &&
    compareFromVersion >= 1 &&
    compareToVersion >= 1 &&
    compareFromVersion !== compareToVersion;

  // Reset zoom and transient states when switching image or version.
  useEffect(() => {
    setZoomPreference(FIT_WIDTH);
    setNaturalSize(null);
    setPendingPin(null);
    setAnnotateMode(false);
  }, [artifactId, version, entryPath]);

  // Single-image loading with strict URL.revokeObjectURL cleanup.
  useEffect(() => {
    if (mode === "compare") return;
    let activeUrl: string | null = null;
    if (bytes !== undefined) {
      const owned = toOwnedBytes(bytes);
      const next = createImageAsset(owned, inferImageMediaType(entryPath, mediaType));
      activeUrl = next.url;
      setAsset(next);
      setLoading(false);
      setLoadError(false);
      return () => {
        if (activeUrl !== null) URL.revokeObjectURL(activeUrl);
      };
    }

    const cached = getCachedArtifactImageBytes({
      artifactId,
      version,
      path: entryPath,
      hostId,
    });
    if (cached !== null) {
      const next = createImageAsset(cached.bytes, cached.mediaType);
      activeUrl = next.url;
      setAsset(next);
      setLoading(false);
      setLoadError(false);
      return () => {
        if (activeUrl !== null) URL.revokeObjectURL(activeUrl);
      };
    }

    const controller = new AbortController();
    setLoading(true);
    setLoadError(false);
    setAsset(null);

    void resolveFullArtifactImageBytes({
      artifactId,
      version,
      path: entryPath,
      hostId,
      mediaType,
      signal: controller.signal,
    })
      .then((fetched) => {
        if (controller.signal.aborted) return;
        const next = createImageAsset(fetched.bytes, fetched.mediaType);
        activeUrl = next.url;
        setAsset(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setAsset(null);
          setLoadError(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      if (activeUrl !== null) URL.revokeObjectURL(activeUrl);
    };
  }, [artifactId, bytes, entryPath, hostId, mediaType, mode, version]);

  // Dual-version parallel image loading in compare mode with strict URL.revokeObjectURL cleanup.
  useEffect(() => {
    if (!isCompareValid || compareFromVersion === undefined || compareToVersion === undefined) {
      setCompareFromAsset(null);
      setCompareToAsset(null);
      setCompareFromSize(null);
      setCompareToSize(null);
      setCompareLoading(false);
      setCompareError(false);
      return;
    }

    const controller = new AbortController();
    let fromUrl: string | null = null;
    let toUrl: string | null = null;
    setCompareLoading(true);
    setCompareError(false);
    setCompareFromAsset(null);
    setCompareToAsset(null);
    setCompareFromSize(null);
    setCompareToSize(null);

    void Promise.all([
      resolveFullArtifactImageBytes({
        artifactId,
        version: compareFromVersion,
        path: entryPath,
        hostId,
        mediaType,
        signal: controller.signal,
      }),
      resolveFullArtifactImageBytes({
        artifactId,
        version: compareToVersion,
        path: entryPath,
        hostId,
        mediaType,
        signal: controller.signal,
      }),
    ])
      .then(([fromRes, toRes]) => {
        if (controller.signal.aborted) return;
        const fromAsset = createImageAsset(fromRes.bytes, fromRes.mediaType);
        const toAsset = createImageAsset(toRes.bytes, toRes.mediaType);
        fromUrl = fromAsset.url;
        toUrl = toAsset.url;
        setCompareFromAsset(fromAsset);
        setCompareToAsset(toAsset);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCompareFromAsset(null);
          setCompareToAsset(null);
          setCompareError(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setCompareLoading(false);
      });

    return () => {
      controller.abort();
      if (fromUrl !== null) URL.revokeObjectURL(fromUrl);
      if (toUrl !== null) URL.revokeObjectURL(toUrl);
    };
  }, [
    artifactId,
    compareFromVersion,
    compareToVersion,
    entryPath,
    hostId,
    isCompareValid,
    mediaType,
  ]);

  const applySplitDom = useCallback((nextPct: number) => {
    const clamped = clampSplitPercent(nextPct);
    liveSplitRef.current = clamped;
    const stage = sliderStageRef.current;
    if (stage !== null) {
      stage.style.setProperty("--split-pct", `${clamped}%`);
    }
    const handle = sliderHandleRef.current;
    if (handle !== null) {
      handle.setAttribute("aria-valuenow", String(Math.round(clamped)));
    }
  }, []);

  const scheduleSplitFromClientX = useCallback(
    (clientX: number) => {
      const rect = dragRectRef.current;
      if (rect === null || rect.width <= 0) return;
      const next = clampSplitPercent(((clientX - rect.left) / rect.width) * 100);
      liveSplitRef.current = next;
      if (rafIdRef.current !== null) return;
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        applySplitDom(liveSplitRef.current);
      });
    },
    [applySplitDom],
  );

  const handleSplitPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      const stage = sliderStageRef.current;
      if (stage === null) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const rect = stage.getBoundingClientRect();
      dragRectRef.current = { left: rect.left, width: rect.width };
      setDraggingSplit(true);
      scheduleSplitFromClientX(event.clientX);
    },
    [scheduleSplitFromClientX],
  );

  const handleSplitPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragRectRef.current === null) return;
      scheduleSplitFromClientX(event.clientX);
    },
    [scheduleSplitFromClientX],
  );

  const finishSplitDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      dragRectRef.current = null;
      applySplitDom(liveSplitRef.current);
      setSplitPct(liveSplitRef.current);
      setDraggingSplit(false);
    },
    [applySplitDom],
  );

  const commitSplit = useCallback(
    (next: number) => {
      const clamped = clampSplitPercent(next);
      applySplitDom(clamped);
      setSplitPct(clamped);
    },
    [applySplitDom],
  );

  const handleSplitKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 10 : 2;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        commitSplit(liveSplitRef.current - step);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        commitSplit(liveSplitRef.current + step);
      } else if (event.key === "Home") {
        event.preventDefault();
        commitSplit(0);
      } else if (event.key === "End") {
        event.preventDefault();
        commitSplit(100);
      }
    },
    [commitSplit],
  );

  const handleStepZoom = useCallback(
    (delta: number) => {
      const base = zoomPreference.kind === "fixed" ? zoomPreference.scale : renderZoom;
      const next = clampImageZoom(Math.round((base + delta) / ZOOM_STEP) * ZOOM_STEP);
      setZoomPreference({ kind: "fixed", scale: next });
    },
    [renderZoom, zoomPreference],
  );

  const canOpenLocal = Boolean(artifactId) && canOpenArtifactLocally(hostId);

  const handleDownloadOriginal = useCallback(async () => {
    if (asset === null) return;
    try {
      const blob = new Blob([asset.bytes], { type: asset.mediaType });
      await saveExportedBlob({
        blob,
        fileName: buildImageDownloadName(title, entryPath),
        mimeType: asset.mediaType,
      });
      onNotify?.(copy.exported, "success");
    } catch {
      onNotify?.(copy.exportFailed);
    }
  }, [asset, copy.exportFailed, copy.exported, entryPath, onNotify, title]);

  const handleOpenLocal = useCallback(async () => {
    await triggerArtifactLocalOpen({
      artifactId,
      version,
      path: entryPath,
      mode: "open",
      hostId,
      onFallbackDownload: handleDownloadOriginal,
      onNotify,
      labels: {
        openedLocal: copy.openedLocal,
        revealedLocal: copy.revealedLocal,
        openLocalFailed: copy.openLocalFailed,
      },
    });
  }, [
    artifactId,
    copy.openLocalFailed,
    copy.openedLocal,
    copy.revealedLocal,
    entryPath,
    handleDownloadOriginal,
    hostId,
    onNotify,
    version,
  ]);

  const handleOverlayClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!annotateMode || isDeleted) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const x = Math.max(0.01, Math.min(0.99, (event.clientX - bounds.left) / bounds.width));
      const y = Math.max(0.01, Math.min(0.99, (event.clientY - bounds.top) / bounds.height));
      setPendingPin({
        x,
        y,
        contextLabel: copy.pointLabel(Math.round(x * 100), Math.round(y * 100)),
      });
    },
    [annotateMode, copy, isDeleted],
  );

  const handleSubmitPin = useCallback(
    async (body: string) => {
      if (pendingPin === null || onCreateComment === undefined) return;
      setSubmittingPin(true);
      try {
        await onCreateComment(
          {
            kind: "diagram_region",
            filePath: entryPath,
            pointRatio: { x: pendingPin.x, y: pendingPin.y },
          },
          body,
        );
        setPendingPin(null);
      } finally {
        setSubmittingPin(false);
      }
    },
    [entryPath, onCreateComment, pendingPin],
  );

  const handleSubmitAndSendPin = useCallback(
    async (body: string) => {
      if (pendingPin === null || onCreateAndSendComment === undefined) return;
      setSubmittingPin(true);
      try {
        await onCreateAndSendComment(
          {
            kind: "diagram_region",
            filePath: entryPath,
            pointRatio: { x: pendingPin.x, y: pendingPin.y },
          },
          body,
        );
        setPendingPin(null);
      } finally {
        setSubmittingPin(false);
      }
    },
    [entryPath, onCreateAndSendComment, pendingPin],
  );

  const zoomLabels = useMemo<ZoomLabels>(
    () => ({
      controls: copy.zoomControls,
      menu: copy.zoomMenu,
      out: copy.zoomOut,
      into: copy.zoomIn,
      fitWidth: copy.fit,
      value: (percent) => `${percent}%`,
    }),
    [copy],
  );
  const noopScrollportRef = useCallback(() => {}, []);

  const compareModeOptions = useMemo<readonly SlidingTabOption<ImageCompareMode>[]>(
    () => [
      {
        value: "slider",
        label: copy.compareSlider,
        icon: <UiIcon icon={MoveHorizontalIcon} size={13} />,
      },
      {
        value: "side",
        label: copy.compareSide,
        icon: <UiIcon icon={Columns2Icon} size={13} />,
      },
      {
        value: "overlay",
        label: copy.compareOverlay,
        icon: <UiIcon icon={LayersIcon} size={13} />,
      },
    ],
    [copy],
  );

  const renderBackdropToggle = () => (
    <div className={css.backdropGroup} role="group" aria-label={copy.backdropGroupAria}>
      <Tooltip label={copy.backdropLight}>
        <button
          type="button"
          className={clsx(css.backdropBtn, backdrop === "light" && css.backdropBtnActive)}
          aria-label={copy.backdropLight}
          aria-pressed={backdrop === "light"}
          data-image-backdrop="light"
          onClick={() => setBackdrop("light")}
        >
          <UiIcon icon={SunIcon} size={13} />
        </button>
      </Tooltip>
      <Tooltip label={copy.backdropChecker}>
        <button
          type="button"
          className={clsx(css.backdropBtn, backdrop === "checker" && css.backdropBtnActive)}
          aria-label={copy.backdropChecker}
          aria-pressed={backdrop === "checker"}
          data-image-backdrop="checker"
          onClick={() => setBackdrop("checker")}
        >
          <UiIcon icon={Grid2x2Icon} size={13} />
        </button>
      </Tooltip>
      <Tooltip label={copy.backdropDark}>
        <button
          type="button"
          className={clsx(css.backdropBtn, backdrop === "dark" && css.backdropBtnActive)}
          aria-label={copy.backdropDark}
          aria-pressed={backdrop === "dark"}
          data-image-backdrop="dark"
          onClick={() => setBackdrop("dark")}
        >
          <UiIcon icon={MoonIcon} size={13} />
        </button>
      </Tooltip>
    </div>
  );

  if (mode === "compare") {
    if (!isCompareValid || compareFromVersion === undefined || compareToVersion === undefined) {
      return (
        <div className={css.stage} data-artifact-image-view="">
          <div className={css.stateBox}>{copy.noPrevious}</div>
        </div>
      );
    }

    if (compareLoading) {
      return (
        <div className={css.stage} data-artifact-image-view="">
          <div className={css.stateBox}>
            <Skeleton height={240} width="72%" />
          </div>
        </div>
      );
    }

    if (compareError || compareFromAsset === null || compareToAsset === null) {
      return (
        <div className={css.stage} data-artifact-image-view="">
          <div className={css.stateBox}>{copy.loadFailed}</div>
        </div>
      );
    }

    const fromLabel = copy.versionLabel(compareFromVersion);
    const toLabel = copy.versionLabel(compareToVersion);
    const fromDim = formatImageDimensionsBadge(
      compareFromSize?.width ?? null,
      compareFromSize?.height ?? null,
      compareFromAsset.byteLength,
    );
    const toDim = formatImageDimensionsBadge(
      compareToSize?.width ?? null,
      compareToSize?.height ?? null,
      compareToAsset.byteLength,
    );
    const splitStyle = {
      "--split-pct": `${splitPct}%`,
      "--overlay-opacity": `${overlayOpacity}`,
    } as CSSProperties;

    return (
      <div
        className={css.stage}
        data-artifact-image-view=""
        data-image-compare-mode={compareMode}
        data-image-backdrop-active={backdrop}
      >
        <div className={clsx(css.compareStage, backdropClass(backdrop))}>
          {compareMode === "side" ? (
            <div className={css.sideGrid} data-image-compare-side="">
              <div className={css.sidePane}>
                <span className={css.versionChip}>
                  <span>{fromLabel}</span>
                  {fromDim ? <span>· {fromDim}</span> : null}
                </span>
                <img
                  src={compareFromAsset.url}
                  alt={`${entryPath} (${fromLabel})`}
                  draggable={false}
                  className={css.compareImg}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setCompareFromSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
              <div className={css.sidePane}>
                <span className={clsx(css.versionChip, css.versionChipTarget)}>
                  <span className={css.targetDot} />
                  <span>{toLabel}</span>
                  {toDim ? <span>· {toDim}</span> : null}
                </span>
                <img
                  src={compareToAsset.url}
                  alt={`${entryPath} (${toLabel})`}
                  draggable={false}
                  className={css.compareImg}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setCompareToSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
            </div>
          ) : compareMode === "overlay" ? (
            <div className={css.sliderStage} style={splitStyle} data-image-compare-overlay="">
              <div className={css.sliderLayer}>
                <img
                  src={compareFromAsset.url}
                  alt={`${entryPath} (${fromLabel})`}
                  draggable={false}
                  className={css.compareImg}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setCompareFromSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
              <div className={clsx(css.sliderLayer, css.overlayToLayer)}>
                <img
                  src={compareToAsset.url}
                  alt={`${entryPath} (${toLabel})`}
                  draggable={false}
                  className={css.compareImg}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setCompareToSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
              <span className={clsx(css.versionChip, css.chipLeft)}>{fromLabel}</span>
              <span className={clsx(css.versionChip, css.versionChipTarget, css.chipRight)}>
                <span className={css.targetDot} />
                <span>
                  {toLabel} · {Math.round(overlayOpacity)}%
                </span>
              </span>
            </div>
          ) : (
            <div
              ref={sliderStageRef}
              className={clsx(css.sliderStage, draggingSplit && css.sliderDragging)}
              style={splitStyle}
              data-image-compare-slider=""
            >
              <div className={css.sliderLayer} data-image-layer="to">
                <img
                  src={compareToAsset.url}
                  alt={`${entryPath} (${toLabel})`}
                  draggable={false}
                  className={css.compareImg}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setCompareToSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>
              <div className={clsx(css.sliderLayer, css.sliderFromLayer)} data-image-layer="from">
                <img
                  src={compareFromAsset.url}
                  alt={`${entryPath} (${fromLabel})`}
                  draggable={false}
                  className={css.compareImg}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setCompareFromSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />
              </div>

              {draggingSplit ? <div className={css.dragShield} aria-hidden="true" /> : null}

              <span className={clsx(css.versionChip, css.chipLeft)} aria-hidden="true">
                {fromLabel}
              </span>
              <span
                className={clsx(css.versionChip, css.versionChipTarget, css.chipRight)}
                aria-hidden="true"
              >
                <span className={css.targetDot} />
                <span>{toLabel}</span>
              </span>

              <div
                ref={sliderHandleRef}
                className={css.dividerRail}
                role="slider"
                tabIndex={0}
                aria-label={copy.sliderAria}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(splitPct)}
                data-image-split-slider=""
                onPointerDown={handleSplitPointerDown}
                onPointerMove={handleSplitPointerMove}
                onPointerUp={finishSplitDrag}
                onPointerCancel={finishSplitDrag}
                onKeyDown={handleSplitKeyDown}
                onDoubleClick={() => commitSplit(50)}
              >
                <span className={css.dividerLine} aria-hidden="true" />
                <span className={css.dividerHandle} aria-hidden="true">
                  <UiIcon icon={MoveHorizontalIcon} size={14} />
                </span>
              </div>
            </div>
          )}
        </div>

        <div className={css.dock} data-artifact-image-compare-dock="">
          <SlidingTabs
            variant="tray"
            size="sm"
            aria-label={copy.compareLayoutAria}
            value={compareMode}
            options={compareModeOptions}
            onChange={setCompareMode}
          />
          <span className={css.dockDivider} aria-hidden="true" />
          {renderBackdropToggle()}
          {compareMode === "overlay" ? (
            <>
              <span className={css.dockDivider} aria-hidden="true" />
              <div className={css.opacityCluster}>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(overlayOpacity)}
                  aria-label={copy.opacityAria}
                  className={css.opacityRange}
                  onChange={(e) => setOverlayOpacity(clampOverlayOpacity(Number(e.target.value)))}
                />
                <span className={css.opacityValue}>{Math.round(overlayOpacity)}%</span>
              </div>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  const metaBadge = formatImageDimensionsBadge(
    naturalSize?.width ?? null,
    naturalSize?.height ?? null,
    asset?.byteLength ?? null,
  );
  const displayZoomPct = Math.round(renderZoom * 100);
  const renderedWidth =
    naturalSize !== null ? Math.max(1, Math.round(naturalSize.width * renderZoom)) : undefined;
  const renderedHeight =
    naturalSize !== null ? Math.max(1, Math.round(naturalSize.height * renderZoom)) : undefined;

  return (
    <div className={css.stage} data-artifact-image-view="" data-image-backdrop-active={backdrop}>
      {loading && asset === null ? (
        <div className={css.stateBox}>
          <Skeleton height={260} width="70%" />
        </div>
      ) : loadError || asset === null ? (
        <div className={css.stateBox}>{copy.loadFailed}</div>
      ) : (
        <div className={clsx(css.canvasHost, backdropClass(backdrop))}>
          <ZoomViewport
            preference={zoomPreference}
            intrinsicWidth={naturalSize?.width}
            horizontalInset={48}
            touchZoom
            labels={zoomLabels}
            signal={zoomAbortRef.current.signal}
            scrollportRef={noopScrollportRef}
            onPreference={setZoomPreference}
            onRenderZoom={setRenderZoom}
          >
            <div className={css.surfaceWrap}>
              <div
                className={css.imageBox}
                data-document-zoom-surface=""
                style={
                  renderedWidth !== undefined && renderedHeight !== undefined
                    ? { width: renderedWidth, height: renderedHeight }
                    : undefined
                }
              >
                <img
                  src={asset.url}
                  alt={title ?? entryPath}
                  draggable={false}
                  className={css.imageElement}
                  width={renderedWidth}
                  height={renderedHeight}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                />

                {annotateMode && !isDeleted ? (
                  <div
                    className={css.annotateOverlay}
                    role="button"
                    tabIndex={0}
                    aria-label={copy.annotateHint}
                    data-artifact-image-annotate-overlay=""
                    onClick={handleOverlayClick}
                  />
                ) : null}

                {t !== undefined && (comments.length > 0 || pendingPin !== null) ? (
                  <ArtifactAnnotationPins
                    comments={comments}
                    selectedCommentId={selectedCommentId}
                    pending={pendingPin}
                    submitting={submittingPin}
                    onSelectComment={onSelectComment}
                    onSubmitPending={handleSubmitPin}
                    onSubmitAndSendPending={
                      onCreateAndSendComment !== undefined ? handleSubmitAndSendPin : undefined
                    }
                    onCancelPending={() => setPendingPin(null)}
                    t={t}
                  />
                ) : null}
              </div>
            </div>
          </ZoomViewport>
        </div>
      )}

      <div className={css.dock} data-artifact-image-dock="">
        {metaBadge ? <span className={css.metaChip}>{metaBadge}</span> : null}
        {metaBadge ? <span className={css.dockDivider} aria-hidden="true" /> : null}
        {renderBackdropToggle()}
        <span className={css.dockDivider} aria-hidden="true" />
        <div className={css.zoomCluster}>
          <Tooltip label={copy.zoomOut}>
            <Button
              variant="ghost"
              size="sm"
              aria-label={copy.zoomOut}
              disabled={renderZoom <= IMAGE_ZOOM_MIN + 0.001}
              icon={<UiIcon icon={MinusIcon} size={13} />}
              onClick={() => handleStepZoom(-ZOOM_STEP)}
            />
          </Tooltip>
          <Button
            variant="ghost"
            size="sm"
            className={css.zoomPercentBtn}
            onClick={() => setZoomPreference({ kind: "fixed", scale: 1 })}
          >
            {displayZoomPct}%
          </Button>
          <Tooltip label={copy.zoomIn}>
            <Button
              variant="ghost"
              size="sm"
              aria-label={copy.zoomIn}
              disabled={renderZoom >= IMAGE_ZOOM_MAX - 0.001}
              icon={<UiIcon icon={AddIcon} size={13} />}
              onClick={() => handleStepZoom(ZOOM_STEP)}
            />
          </Tooltip>
          <Button
            variant={zoomPreference.kind === "fit-width" ? "tinted" : "ghost"}
            size="sm"
            icon={<UiIcon icon={MaximizeIcon} size={13} />}
            onClick={() => setZoomPreference(FIT_WIDTH)}
          >
            {copy.fit}
          </Button>
        </div>

        <span className={css.dockDivider} aria-hidden="true" />
        {canOpenLocal ? (
          <Tooltip label={copy.openLocalTooltip}>
            <Button
              variant="ghost"
              size="sm"
              disabled={asset === null}
              icon={<UiIcon icon={LinkSquareIcon} size={14} />}
              onClick={() => void handleOpenLocal()}
            >
              {copy.openLocal}
            </Button>
          </Tooltip>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            disabled={asset === null}
            icon={<UiIcon icon={DownloadIcon} size={14} />}
            onClick={() => void handleDownloadOriginal()}
          >
            {copy.download}
          </Button>
        )}

        {!isDeleted && onCreateComment !== undefined && t !== undefined ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Button
              variant={annotateMode ? "tinted" : "ghost"}
              size="sm"
              aria-pressed={annotateMode}
              icon={<UiIcon icon={ChatRoundPlusIcon} size={14} />}
              onClick={() => {
                setAnnotateMode((prev) => {
                  const next = !prev;
                  if (!next) setPendingPin(null);
                  return next;
                });
              }}
            >
              {copy.annotateMode}
            </Button>
          </>
        ) : null}

        {!isDeleted && onNotify !== undefined && t !== undefined ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <ArtifactAskAgentPill
              artifactId={artifactId}
              title={title ?? artifactId}
              version={version}
              variant="dock"
              onNotify={onNotify}
              t={t}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}
