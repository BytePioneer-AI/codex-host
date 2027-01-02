/**
 * Automatic local image preview strip rendered directly beneath a
 * Markdown paragraph, list item, or table in settled chat replies.
 *
 * - Viewport-gated resolution via IntersectionObserver (`rootMargin: "200px 0px"`)
 *   prevents firing Group Chat Desktop RPC or media requests for off-screen blocks.
 * - Adapts to async resolvers that return `undefined` on cache miss before
 *   re-rendering with a resolved URL, without flashing broken placeholders.
 * - Silently hides individual images that fail to decode (collapsing the whole
 *   strip when none succeed) while leaving the inline prose link untouched.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import { ImageLightbox } from "../ImageLightbox.tsx";
import { useImageLightboxGallery } from "../ImageLightboxGallery.tsx";
import { routeAnnotatedFileToComposer } from "../image-annotator-core.ts";
import {
  isControlledSameOriginImageUrl,
  useControlledImagePreview,
} from "../image-downsample/index.ts";
import { normalizeLightboxImageUrl } from "./extract-images.ts";
import { freshImageUrl, nextImageLoad } from "./image-load.ts";
import type { LocalImagePreviewItem } from "./local-image-previews.ts";
import { useMarkdownDelegate } from "./MarkdownDelegate.tsx";
import css from "./LocalImagePreviews.module.css";

/** Maximum thumbnails rendered per block; extra images roll into a `+N` badge on the last tile. */
export const MAX_VISIBLE_LOCAL_IMAGE_PREVIEWS = 3;

const VIEWPORT_ROOT_MARGIN = "200px 0px";

type FileImagesDelegate = NonNullable<ReturnType<typeof useMarkdownDelegate>["fileImages"]>;

const LocalImagePreviewTile = memo(function LocalImagePreviewTile({
  item,
  src,
  single,
  overflowCount,
  fileImages,
  onFailed,
}: {
  readonly item: LocalImagePreviewItem;
  readonly src: string;
  readonly single: boolean;
  readonly overflowCount: number;
  readonly fileImages: FileImagesDelegate;
  readonly onFailed: (normalizedPath: string) => void;
}): ReactNode {
  const [status, setStatus] = useState<"loading" | "ready" | "revealed">("loading");
  const [retryLoad, setRetryLoad] = useState<number | undefined>(undefined);
  const [thumbnailFailedSrc, setThumbnailFailedSrc] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const gallery = useImageLightboxGallery();
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  const effectiveSrc = retryLoad !== undefined ? freshImageUrl(src, retryLoad) : src;
  const controlledPreviewEligible = isControlledSameOriginImageUrl(effectiveSrc);
  const controlledPreview = useControlledImagePreview({
    originalUrl: effectiveSrc,
    enabled: controlledPreviewEligible,
    scopeKey: fileImages.scopeKey,
    displayWidthPx: single ? 420 : 220,
    maxLongEdgePx: single ? 1280 : 768,
  });

  const useThumbnailUrl =
    controlledPreviewEligible &&
    controlledPreview.url !== undefined &&
    thumbnailFailedSrc !== controlledPreview.url;
  const displaySrc = !controlledPreviewEligible
    ? effectiveSrc
    : useThumbnailUrl
      ? controlledPreview.url
      : controlledPreview.fallbackToDirect || thumbnailFailedSrc !== null
        ? effectiveSrc
        : undefined;

  const observeRef = controlledPreview.observeRef;
  const attachButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      buttonRef.current = node;
      observeRef(node);
    },
    [observeRef],
  );

  const imgRef = useRef<HTMLImageElement | null>(null);
  const srcRef = useRef<string | undefined>(displaySrc);
  srcRef.current = displaySrc;
  const attachImgRef = useCallback((node: HTMLImageElement | null) => {
    const prev = imgRef.current;
    imgRef.current = node;
    if (prev !== null && prev !== node) {
      prev.removeAttribute("src");
    }
    if (node !== null && !node.hasAttribute("src") && srcRef.current !== undefined) {
      node.src = srcRef.current;
    }
  }, []);

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (el !== null && displaySrc !== undefined && el.complete && el.naturalWidth > 0) {
      setStatus("ready");
    }
  }, [displaySrc]);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const loading = status === "loading";
  const baseLabel = item.alt ? `${fileImages.labels.open}: ${item.alt}` : fileImages.labels.open;
  const ariaLabel = overflowCount > 0 ? `${baseLabel} (+${String(overflowCount)})` : baseLabel;

  const handleOpen = (): void => {
    if (loading) return;
    const galleryTarget = fileImages.resolveGalleryTarget?.(item.path);
    const resolvedKey = galleryTarget?.key ?? `url:${normalizeLightboxImageUrl(effectiveSrc)}`;
    const resolvedFilePath = galleryTarget?.filePath ?? item.path;
    const onInsert =
      fileImages.onInsertAnnotatedImage === null
        ? null
        : (fileImages.onInsertAnnotatedImage ??
          ((file: File) => routeAnnotatedFileToComposer(file, imgRef.current)));

    if (
      gallery !== null &&
      gallery.openImage({
        key: resolvedKey,
        src: effectiveSrc,
        alt: item.alt,
        fileName: item.fileName,
        filePath: resolvedFilePath,
        returnFocusTarget: buttonRef.current,
        fallbackEntry: {
          key: resolvedKey,
          src: effectiveSrc,
          thumbnailSrc: useThumbnailUrl ? displaySrc : undefined,
          alt: item.alt,
          fileName: item.fileName,
          filePath: resolvedFilePath,
          loadOriginal: galleryTarget?.loadOriginal,
          returnFocusTarget: buttonRef.current,
          onInsert,
        },
      })
    ) {
      return;
    }
    setOpen(true);
  };

  return (
    <>
      <button
        ref={attachButtonRef}
        type="button"
        className={clsx(
          css.tile,
          single ? css.tileSingle : css.tileGrid,
          loading && css.tileLoading,
          single && loading && css.tileSingleLoading,
        )}
        title={loading ? fileImages.labels.loading : item.alt}
        aria-label={loading ? fileImages.labels.loading : ariaLabel}
        aria-busy={loading || undefined}
        data-local-image-preview-tile=""
        data-local-image-path={item.path}
        onClick={handleOpen}
      >
        <img
          ref={attachImgRef}
          className={clsx(
            css.image,
            single ? css.imageSingle : css.imageGrid,
            loading && css.imageLoading,
            status === "revealed" && css.imageReveal,
          )}
          src={displaySrc}
          alt={item.alt}
          onLoad={(event) => {
            if (imgRef.current !== event.currentTarget) return;
            setStatus((current) => (current === "loading" ? "revealed" : current));
          }}
          onError={(event) => {
            if (imgRef.current !== event.currentTarget) return;
            if (useThumbnailUrl && controlledPreview.url !== undefined) {
              const retried = controlledPreview.retry();
              setThumbnailFailedSrc(retried ? null : controlledPreview.url);
              return;
            }
            if (retryLoad === undefined) {
              const load = nextImageLoad();
              if (freshImageUrl(src, load) !== effectiveSrc) {
                setThumbnailFailedSrc(null);
                setRetryLoad(load);
                return;
              }
            }
            onFailed(item.normalizedPath);
          }}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
        {overflowCount > 0 && (
          <span
            className={css.overflowMask}
            data-local-image-overflow={String(overflowCount)}
            aria-hidden="true"
          >
            +{overflowCount}
          </span>
        )}
      </button>
      {gallery === null && (
        <ImageLightbox
          open={open}
          src={effectiveSrc}
          thumbnailSrc={useThumbnailUrl ? displaySrc : undefined}
          alt={item.alt}
          labels={fileImages.labels}
          onClose={close}
          annotate={{
            fileName: item.fileName,
            onInsert:
              fileImages.onInsertAnnotatedImage === null
                ? undefined
                : (fileImages.onInsertAnnotatedImage ??
                  ((file) => routeAnnotatedFileToComposer(file, imgRef.current))),
          }}
        />
      )}
    </>
  );
});

export interface LocalImagePreviewsProps {
  readonly items: readonly LocalImagePreviewItem[];
}

export const LocalImagePreviews = memo(function LocalImagePreviews({
  items,
}: LocalImagePreviewsProps): ReactNode {
  const { fileImages } = useMarkdownDelegate();
  const [inViewport, setInViewport] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );
  const [failedPaths, setFailedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const hasFileImages = fileImages !== undefined;

  // Reset per-item decode failures when switching sessions/rooms or when items change.
  const scopeKey = fileImages?.scopeKey;
  useEffect(() => {
    setFailedPaths((current) => (current.size === 0 ? current : new Set()));
  }, [items, scopeKey]);

  useEffect(() => {
    if (inViewport || !hasFileImages) return;
    if (typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    const sentinel = sentinelRef.current;
    if (sentinel === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: VIEWPORT_ROOT_MARGIN },
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
    };
  }, [inViewport, hasFileImages]);

  const handleFailed = useCallback((normalizedPath: string) => {
    setFailedPaths((current) => {
      if (current.has(normalizedPath)) return current;
      const next = new Set(current);
      next.add(normalizedPath);
      return next;
    });
  }, []);

  if (fileImages === undefined || items.length === 0) return null;

  if (!inViewport) {
    return (
      <div
        ref={sentinelRef}
        className={css.sentinel}
        data-local-image-previews-pending=""
        aria-hidden="true"
      />
    );
  }

  const remaining = items.filter((item) => !failedPaths.has(item.normalizedPath));
  if (remaining.length === 0) return null;

  const visibleItems = remaining.slice(0, MAX_VISIBLE_LOCAL_IMAGE_PREVIEWS);
  const overflowCount = Math.max(0, remaining.length - visibleItems.length);

  const resolvedEntries: { readonly item: LocalImagePreviewItem; readonly src: string }[] = [];
  for (const item of visibleItems) {
    const resolved = fileImages.resolve(item.path);
    if (typeof resolved === "string" && resolved !== "") {
      resolvedEntries.push({ item, src: resolved });
    }
  }

  if (resolvedEntries.length === 0) return null;

  const isSingle = resolvedEntries.length === 1 && overflowCount === 0;
  const gridClass = isSingle
    ? css.single
    : resolvedEntries.length === 2
      ? css.gridTwo
      : css.gridThree;

  return (
    <div
      className={clsx(css.strip, gridClass)}
      data-local-image-previews={isSingle ? "single" : "grid"}
    >
      {resolvedEntries.map((entry, index) => (
        <LocalImagePreviewTile
          key={`${entry.item.normalizedPath}:${entry.src}`}
          item={entry.item}
          src={entry.src}
          single={isSingle}
          overflowCount={index === resolvedEntries.length - 1 ? overflowCount : 0}
          fileImages={fileImages}
          onFailed={handleFailed}
        />
      ))}
    </div>
  );
});
