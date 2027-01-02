import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  HistoricalImageLease,
  MessageImageLoader,
  OriginalImageLease,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  IconRefreshOutlineRegular,
  ImageLightbox,
  StateDot,
  createAbortError,
  isAbortError,
  routeAnnotatedFileToComposer,
  useImageLightboxGallery,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ImageLightboxLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./MessageImage.module.css";

const IMAGE_LOAD_MARGIN_PX = 600;

interface SharedImageObserver {
  readonly observer: IntersectionObserver;
  readonly callbacks: Map<Element, () => void>;
}

const imageObservers = new WeakMap<Element, SharedImageObserver>();
let viewportImageObserver: SharedImageObserver | null = null;

function sharedImageObserverFor(root: Element | null): SharedImageObserver {
  if (root !== null) {
    const existing = imageObservers.get(root);
    if (existing !== undefined) return existing;
  } else if (viewportImageObserver !== null) {
    return viewportImageObserver;
  }
  const callbacks = new Map<Element, () => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const onVisible = callbacks.get(entry.target);
        if (onVisible !== undefined) {
          callbacks.delete(entry.target);
          observer.unobserve(entry.target);
          onVisible();
        }
      }
    },
    { root, rootMargin: `${IMAGE_LOAD_MARGIN_PX}px 0px` },
  );
  const created: SharedImageObserver = { observer, callbacks };
  if (root !== null) {
    imageObservers.set(root, created);
  } else {
    viewportImageObserver = created;
  }
  return created;
}

export type { OriginalImageLease };
export type ImageLoader = MessageImageLoader;
type ImageAttachmentRef = Parameters<MessageImageLoader>[0];

/** One gallery entry: a durable admitted reference, or a submission echo's local preview. */
export type MessageImageSpec =
  | {
      readonly attachment: ImageAttachmentRef;
      /** Presentation-only name for the thumbnail and lightbox; loading uses the original reference. */
      readonly label?: string;
    }
  | {
      readonly preview: {
        readonly url: string;
        readonly name?: string;
        readonly width?: number;
        readonly height?: number;
      };
    };

/** Message-image strings the owner resolves from its own locale namespace. */
export interface MessageImageLabels {
  /** Fallback display name for an unnamed image. */
  image: string;
  /** Thumbnail tooltip inviting the original-image preview. */
  open: string;
  /** Accessible thumbnail label; receives the image's display name. */
  openNamed: (label: string) => string;
  /** Loading placeholder shown until bytes resolve. */
  loading: string;
  /** Retry-control label shown when the load fails. */
  loadFailed: string;
  /** Non-retryable resource-limit failure. */
  tooLarge: string;
  /** Lightbox strings forwarded to the opened preview. */
  lightbox: ImageLightboxLabels;
}

/** Display box for a lone image (DeepSeek Chat rule): long edge 240px with
 * the rendered aspect ratio clamped to [0.25, 4] — the overflow is cropped by
 * `object-fit: cover` — and never upscaled past the image's natural size. The
 * crop anchor keeps the top of very tall images and the left of very wide
 * ones, where the informative content usually starts. */
function singleFit(dimensions: { readonly width: number; readonly height: number }): {
  width: number;
  height: number;
  objectPosition: string;
} {
  const natural = dimensions.width / dimensions.height;
  const ratio = Math.min(4, Math.max(0.25, natural));
  const box =
    ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 };
  const scale = Math.min(1, dimensions.width / box.width, dimensions.height / box.height);
  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
    objectPosition: natural < 0.25 ? "center top" : natural > 4 ? "left center" : "center",
  };
}

function validDimensions(
  size: { readonly width: number; readonly height: number } | undefined,
): { readonly width: number; readonly height: number } | undefined {
  return size !== undefined &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
    ? size
    : undefined;
}

/** Intrinsic dimensions of one gallery entry; a preview's stay unknown until its intake probe resolved. */
function dimensionsOf(
  image: MessageImageSpec,
): { readonly width: number; readonly height: number } | undefined {
  if ("attachment" in image) return validDimensions(image.attachment);
  return image.preview.width !== undefined && image.preview.height !== undefined
    ? validDimensions({ width: image.preview.width, height: image.preview.height })
    : undefined;
}

/**
 * Compact history renderer with retryable loading and click-to-open original
 * preview. A lone image renders at its `singleFit` size; an image among
 * several renders as a fixed 64px square tile. The preview arm displays its
 * local URL directly — no loader round-trip, no failure/retry surface.
 * List thumbnails use status icons with localized tooltips and accessible names.
 *
 * @param props.image - the durable reference to load, or the local preview to display.
 * @param props.load - session-authorized URL loader for the durable arm.
 * @param props.variant - lone image, cropped gallery tile, or uncropped list thumbnail.
 * @param props.labels - resolved strings (tooltip, loading, retry, lightbox).
 * @returns the bounded thumbnail button, or the retry control on failure.
 */
export function MessageImage({
  image,
  load,
  variant,
  labels,
}: {
  image: MessageImageSpec;
  load: ImageLoader;
  variant: "single" | "tile" | "thumbnail";
  labels: MessageImageLabels;
}) {
  const preview = "preview" in image ? image.preview : undefined;
  const attachment = "attachment" in image ? image.attachment : undefined;
  const gallery = useImageLightboxGallery();
  const frameRef = useRef<HTMLButtonElement | null>(null);
  const previewLeaseRef = useRef<HistoricalImageLease | null>(null);
  const [loaded, setLoaded] = useState<string | null>(() =>
    attachment === undefined || typeof load.peekLease === "function"
      ? null
      : (load.peek?.(attachment) ?? null),
  );
  const [nearViewport, setNearViewport] = useState<boolean>(
    () =>
      preview !== undefined ||
      attachment === undefined ||
      typeof IntersectionObserver === "undefined" ||
      (typeof load.peekLease !== "function" && load.peek?.(attachment) !== undefined),
  );
  const [error, setError] = useState<"unavailable" | "too-large" | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const [open, setOpen] = useState(false);
  const [originalSrc, setOriginalSrc] = useState<string | null>(null);
  const [documentHidden, setDocumentHidden] = useState<boolean>(
    () => typeof document !== "undefined" && document.hidden === true,
  );
  const originalReadyPromiseRef = useRef<Promise<string | null> | null>(null);
  const originalLeaseRef = useRef<OriginalImageLease | null>(null);
  const originalInFlightRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const ensureOriginalReady = useCallback(() => {
    if (originalLeaseRef.current !== null) {
      return Promise.resolve(originalLeaseRef.current.url);
    }
    if (originalReadyPromiseRef.current !== null) {
      return originalReadyPromiseRef.current;
    }
    if (attachment === undefined || typeof load.loadOriginal !== "function") {
      return Promise.resolve(null);
    }
    const explicitPromise = load
      .loadOriginal(attachment)
      .then((resolved) => {
        if (!mountedRef.current) {
          resolved.release();
          return resolved.url;
        }
        originalLeaseRef.current?.release();
        originalLeaseRef.current = resolved;
        setOriginalSrc(resolved.url);
        return resolved.url;
      })
      .catch(() => null);
    originalReadyPromiseRef.current = explicitPromise;
    return explicitPromise;
  }, [attachment, load]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onVisibilityChange = (): void => {
      const hidden = document.hidden === true;
      setDocumentHidden(hidden);
      if (hidden && originalInFlightRef.current !== null) {
        originalInFlightRef.current.abort(createAbortError());
        originalInFlightRef.current = null;
        if (originalLeaseRef.current === null) {
          originalReadyPromiseRef.current = null;
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  // Retry re-arms the one load effect below, so every attempt — first load or
  // retry — runs under the same liveness guard and the same reset.
  const [attempt, setAttempt] = useState(0);
  const [retry, setRetry] = useState<{
    id: ImageAttachmentRef["attachmentId"];
    cached: string | undefined;
    once: ImageLoader;
  }>();
  const retryLoad =
    retry &&
    attachment &&
    retry.id === attachment.attachmentId &&
    retry.cached === load.peek?.(attachment)
      ? retry.once
      : undefined;
  const thumbnailLoad = retryLoad ?? load;
  const request = useCallback(() => {
    setNearViewport(true);
    if (attachment && load.reload) {
      // A click owns one revalidation even if a live update replaces the loader mid-read.
      const cached = load.peek?.(attachment);
      const reload = load.reload;
      const pending = Promise.resolve().then(() => reload(attachment));
      let resolved: string | undefined;
      // Preserve the recovered URL while the upstream cache still points to the failed one.
      void pending.then(
        (url) => {
          resolved = url;
        },
        () => {},
      );
      const once: ImageLoader = () => pending;
      once.peek = () => resolved;
      setRetry({ id: attachment.attachmentId, cached, once });
    }
    setAttempt((a) => a + 1);
  }, [attachment, load]);
  const close = useCallback(() => {
    setOpen(false);
  }, []);
  const dimensions = useMemo(() => dimensionsOf(image), [image]);
  const recordedOriginal =
    attachment === undefined ? undefined : validDimensions(load.dimensions?.(attachment));
  const knownOriginal = recordedOriginal ?? dimensions;
  const fit = useMemo(() => {
    if (variant !== "single") return undefined;
    // A preview whose intake probe has not resolved sizes as a square crop;
    // the durable replacement or recorded original naturalWidth/naturalHeight
    // supplies the exact aspect ratio without layout shift from thumbnail dimensions.
    const size = knownOriginal ?? natural;
    return size === undefined
      ? { width: 240, height: 240, aspectRatio: "1 / 1", objectPosition: "center" }
      : (() => {
          const box = singleFit(size);
          return { ...box, aspectRatio: `${box.width} / ${box.height}` };
        })();
  }, [knownOriginal, natural, variant]);

  useLayoutEffect(() => {
    if (attachment === undefined) return;
    if (typeof thumbnailLoad.peekLease !== "function") {
      const cached = thumbnailLoad.peek?.(attachment);
      if (cached !== undefined) {
        setLoaded(cached);
        setNearViewport(true);
        return;
      }
    }
    if (nearViewport || typeof IntersectionObserver === "undefined") {
      if (!nearViewport) setNearViewport(true);
      return;
    }
    const frame = frameRef.current;
    if (frame === null) return;
    const scrollport = frame.closest("[data-conversation-scroll]");
    const shared = sharedImageObserverFor(scrollport);
    shared.callbacks.set(frame, () => {
      setNearViewport(true);
    });
    shared.observer.observe(frame);
    return () => {
      shared.callbacks.delete(frame);
      shared.observer.unobserve(frame);
    };
  }, [attachment, thumbnailLoad, nearViewport]);

  useEffect(() => {
    const lease = previewLeaseRef.current;
    if (lease !== null && loaded === lease.url) {
      lease.confirmUrlChange();
    }
  }, [loaded]);

  useLayoutEffect(() => {
    if (attachment === undefined) return;
    let live = true;
    let heldLease: HistoricalImageLease | null = null;
    let unsubLease: (() => void) | null = null;

    const attachLease = (lease: HistoricalImageLease): void => {
      heldLease = lease;
      previewLeaseRef.current = lease;
      unsubLease = lease.subscribeUrlChange((nextUrl) => {
        if (live) setLoaded(nextUrl);
      });
      setError(null);
      setLoaded(lease.url);
    };

    const releaseHeldLease = (): void => {
      unsubLease?.();
      unsubLease = null;
      if (heldLease !== null) {
        if (previewLeaseRef.current === heldLease) {
          previewLeaseRef.current = null;
        }
        heldLease.release();
        heldLease = null;
      }
    };

    if (typeof thumbnailLoad.peekLease === "function") {
      const syncLease = thumbnailLoad.peekLease(attachment);
      if (syncLease !== undefined) {
        attachLease(syncLease);
        setNearViewport(true);
        return () => {
          live = false;
          releaseHeldLease();
        };
      }
    } else {
      const cached = thumbnailLoad.peek?.(attachment) ?? null;
      if (cached !== null) {
        setError(null);
        setLoaded(cached);
        return;
      }
    }

    if (documentHidden) {
      return;
    }

    if (!nearViewport && attempt === 0) {
      setError(null);
      setNatural(undefined);
      setLoaded(null);
      return;
    }

    setError(null);
    setNatural(undefined);
    setLoaded(null);

    if (typeof thumbnailLoad.acquireLease === "function") {
      const controller = new AbortController();
      void thumbnailLoad
        .acquireLease(attachment, { signal: controller.signal })
        .then((lease) => {
          if (!live || controller.signal.aborted) {
            lease.release();
            return;
          }
          attachLease(lease);
        })
        .catch((error: unknown) => {
          if (!live || controller.signal.aborted || isAbortError(error)) {
            if (retryLoad && isAbortError(error)) {
              setRetry((current) => (current?.once === retryLoad ? undefined : current));
            }
            return;
          }
          const reason =
            error !== null && typeof error === "object" && "details" in error
              ? (error.details as { reason?: unknown } | undefined)?.reason
              : undefined;
          setError(
            reason === "IMAGE_TOO_LARGE" || reason === "IMAGE_TOO_MANY_PIXELS"
              ? "too-large"
              : "unavailable",
          );
        });
      return () => {
        live = false;
        controller.abort(createAbortError());
        releaseHeldLease();
      };
    }

    const controller = new AbortController();
    void thumbnailLoad(attachment, { signal: controller.signal })
      .then((url) => {
        if (live && !controller.signal.aborted) setLoaded(url);
      })
      .catch((error: unknown) => {
        if (!live || controller.signal.aborted || isAbortError(error)) {
          if (retryLoad && isAbortError(error)) {
            setRetry((current) => (current?.once === retryLoad ? undefined : current));
          }
          return;
        }
        const reason =
          error !== null && typeof error === "object" && "details" in error
            ? (error.details as { reason?: unknown } | undefined)?.reason
            : undefined;
        setError(
          reason === "IMAGE_TOO_LARGE" || reason === "IMAGE_TOO_MANY_PIXELS"
            ? "too-large"
            : "unavailable",
        );
      });
    return () => {
      live = false;
      controller.abort(createAbortError());
    };
  }, [attachment, thumbnailLoad, attempt, nearViewport, retryLoad, documentHidden]);

  useEffect(() => {
    if (!open || attachment === undefined || typeof load.loadOriginal !== "function") {
      originalInFlightRef.current?.abort(createAbortError());
      originalInFlightRef.current = null;
      if (originalLeaseRef.current !== null) {
        originalLeaseRef.current.release();
        originalLeaseRef.current = null;
      }
      setOriginalSrc(null);
      originalReadyPromiseRef.current = null;
      return;
    }
    if (originalLeaseRef.current !== null) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden === true) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    originalInFlightRef.current = controller;
    setOriginalSrc(null);
    const pendingOriginal = load
      .loadOriginal(attachment, { signal: controller.signal })
      .then((resolved) => {
        if (originalInFlightRef.current === controller) {
          originalInFlightRef.current = null;
        }
        if (!active || controller.signal.aborted) {
          resolved.release();
          return null;
        }
        originalLeaseRef.current = resolved;
        setOriginalSrc(resolved.url);
        return resolved.url;
      })
      .catch(() => {
        if (originalInFlightRef.current === controller) {
          originalInFlightRef.current = null;
        }
        // Retain the loaded thumbnail inside the lightbox if original fetch fails or is paused.
        return null;
      });
    originalReadyPromiseRef.current = pendingOriginal;
    void pendingOriginal;
    return () => {
      active = false;
      if (originalInFlightRef.current === controller) {
        originalInFlightRef.current = null;
      }
      controller.abort(createAbortError());
      originalReadyPromiseRef.current = null;
    };
  }, [open, attachment, load]);

  useEffect(() => {
    return () => {
      originalInFlightRef.current?.abort(createAbortError());
      originalInFlightRef.current = null;
      if (originalLeaseRef.current !== null) {
        originalLeaseRef.current.release();
        originalLeaseRef.current = null;
      }
    };
  }, [attachment, load]);

  const src = preview?.url ?? loaded;
  const hasOriginal = attachment !== undefined && typeof load.loadOriginal === "function";
  const imgRef = useRef<HTMLImageElement | null>(null);
  const srcRef = useRef<string | null>(src);
  srcRef.current = src;
  const attachImgRef = useCallback((node: HTMLImageElement | null) => {
    const prev = imgRef.current;
    imgRef.current = node;
    if (prev !== null && prev !== node) {
      prev.removeAttribute("src");
    }
    if (node !== null && !node.hasAttribute("src") && srcRef.current !== null) {
      node.src = srcRef.current;
    }
  }, []);
  const label =
    ("attachment" in image ? image.label : undefined) ??
    preview?.name ??
    attachment?.name ??
    labels.image;
  const loadingThumbnail = variant === "thumbnail" && src === null;
  if (error === "too-large")
    return (
      <div className={css.error} data-variant={variant} role="status" title={labels.tooLarge}>
        {labels.tooLarge}
      </div>
    );
  if (error)
    return (
      <button
        type="button"
        className={css.error}
        data-variant={variant}
        title={variant === "thumbnail" ? labels.loadFailed : undefined}
        aria-label={variant === "thumbnail" ? labels.loadFailed : undefined}
        onClick={request}
      >
        {variant === "thumbnail" ? (
          <span aria-hidden="true">
            <IconRefreshOutlineRegular />
          </span>
        ) : (
          labels.loadFailed
        )}
      </button>
    );
  return (
    <>
      <button
        ref={frameRef}
        type="button"
        className={css.frame}
        data-variant={variant}
        style={
          fit === undefined
            ? undefined
            : { width: fit.width, height: fit.height, aspectRatio: fit.aspectRatio }
        }
        title={loadingThumbnail ? labels.loading : labels.open}
        aria-label={loadingThumbnail ? labels.loading : labels.openNamed(label)}
        aria-busy={loadingThumbnail || undefined}
        onClick={() => {
          if (src === null) return;
          if (gallery !== null) {
            const openKey =
              attachment !== undefined
                ? `att:${attachment.attachmentId}`
                : `preview:${preview!.url}`;
            const currentSrc = preview !== undefined ? preview.url : (originalSrc ?? src);
            if (
              gallery.openImage({
                key: openKey,
                src: currentSrc,
                alt: label,
                fileName: label,
                returnFocusTarget: frameRef.current,
                fallbackEntry: {
                  key: openKey,
                  src: currentSrc,
                  alt: label,
                  fileName: label,
                  loadOriginal:
                    attachment !== undefined && typeof load.loadOriginal === "function"
                      ? (options) => load.loadOriginal!(attachment, options)
                      : undefined,
                  returnFocusTarget: frameRef.current,
                },
              })
            ) {
              return;
            }
          }
          setOpen(true);
        }}
      >
        {src === null ? (
          <span className={css.loading} aria-hidden={loadingThumbnail || undefined}>
            {loadingThumbnail ? (
              <StateDot state="ongoing" size={16} inheritColor />
            ) : (
              labels.loading
            )}
          </span>
        ) : (
          <img
            ref={attachImgRef}
            src={src}
            alt={label}
            loading="lazy"
            decoding="async"
            onLoad={(event) => {
              if (imgRef.current !== event.currentTarget || knownOriginal !== undefined) return;
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              if (width > 0 && height > 0)
                setNatural((previous) =>
                  previous?.width === width && previous.height === height
                    ? previous
                    : { width, height },
                );
            }}
            onError={(event) => {
              if (imgRef.current !== event.currentTarget) return;
              if (attachment !== undefined) {
                load.invalidate?.(attachment);
              }
              setError("unavailable");
            }}
            style={fit === undefined ? undefined : { objectPosition: fit.objectPosition }}
          />
        )}
      </button>
      {gallery === null && (
        <ImageLightbox
          open={open && src !== null}
          src={hasOriginal ? (originalSrc ?? "") : (src ?? "")}
          thumbnailSrc={hasOriginal ? (src ?? undefined) : undefined}
          alt={label}
          labels={labels.lightbox}
          onClose={close}
          annotate={{
            fileName: label,
            onInsert: (file) => routeAnnotatedFileToComposer(file, frameRef.current),
            ensureOriginalReady: hasOriginal ? ensureOriginalReady : undefined,
          }}
        />
      )}
    </>
  );
}

/** Wrapping image group shared by user and assistant history: a lone image
 * renders large unless its owner requests compact tiles or contained list thumbnails. */
export function ImageGallery({
  images,
  load,
  align,
  compact = false,
  thumbnail = false,
  labels,
}: {
  images: readonly MessageImageSpec[];
  load: ImageLoader;
  align: "start" | "end";
  compact?: boolean;
  thumbnail?: boolean;
  labels: MessageImageLabels;
}) {
  if (images.length === 0) return null;
  const variant = thumbnail ? "thumbnail" : compact || images.length > 1 ? "tile" : "single";
  return (
    <div className={css.gallery} data-align={align}>
      {images.map((image, index) => (
        <MessageImage
          key={`${"attachment" in image ? image.attachment.attachmentId : image.preview.url}:${index}`}
          image={image}
          load={load}
          variant={variant}
          labels={labels}
        />
      ))}
    </div>
  );
}
