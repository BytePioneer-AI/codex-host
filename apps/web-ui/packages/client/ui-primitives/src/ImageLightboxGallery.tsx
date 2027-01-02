/**
 * Conversation-scoped image lightbox gallery context.
 * Centralizes a single `ImageLightbox` per conversation/group view so clicking any
 * image navigates across the entire loaded transcript via Left/Right arrows while
 * lazily leasing high-resolution originals and releasing them on switch/close.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { ImageLightbox, type ImageLightboxLabels } from "./ImageLightbox.tsx";
import { Button } from "./Button.tsx";
import { StateDot } from "./StateDot.tsx";
import { routeAnnotatedFileToComposer } from "./image-annotator-core.ts";
import {
  isLightboxRenderableImagePath,
  lightboxImageNameOf,
  normalizeGalleryFilePath,
  normalizeLightboxImageUrl,
} from "./markdown/extract-images.ts";
import { freshImageUrl, nextImageLoad } from "./markdown/image-load.ts";
import css from "./ImageLightbox.module.css";

/**
 * Custom DOM event dispatched inside a conversation container (e.g. by extensions or
 * context menus) to request opening a local/workspace image in the owning conversation's
 * lightbox gallery. Callers check `event.defaultPrevented` to know whether the host handled it.
 */
export const OPEN_IMAGE_LIGHTBOX_EVENT = "dsh:open-image-lightbox";

/** Payload for `OPEN_IMAGE_LIGHTBOX_EVENT`. */
export interface OpenImageLightboxEventDetail {
  /** Workspace or absolute file path resolved through the owning conversation's safe image policy. */
  readonly path?: string | undefined;
  /** Optional display title / alt text. */
  readonly alt?: string | undefined;
  /** Optional export filename for the annotator. */
  readonly fileName?: string | undefined;
  /** Element that triggered the open, used for focus restoration and composer scoping. */
  readonly returnFocusTarget?: HTMLElement | null | undefined;
}

/** One original-resolution image lease returned by durable attachment loaders. */
export interface LightboxOriginalLease {
  readonly url: string;
  readonly release: () => void;
}

/** One navigable image item inside a conversation gallery. */
export interface LightboxGalleryEntry {
  /** Stable identifier for matching clicks (e.g. `att:<id>`, `url:<norm>`, `path:<norm>`). */
  readonly key: string;
  /** Immediately displayable URL (thumbnail, blob, or resolved media URL), or `""` when lazy-loaded. */
  readonly src: string;
  /** List thumbnail, separate from the URL used for matching and opening the original. */
  readonly thumbnailSrc?: string | undefined;
  /** Display name / accessible alt text. */
  readonly alt: string;
  /** Filename used when exporting annotated images. */
  readonly fileName?: string | undefined;
  /** Optional local/workspace file path for cross-entry matching. */
  readonly filePath?: string | undefined;
  /** Optional lazy URL loader when `src` is initially empty (e.g. scrolled-out history or RPC cache). */
  readonly loadUrl?: (() => Promise<string | LightboxOriginalLease>) | undefined;
  /** Optional high-resolution original loader with deterministic lease cleanup. */
  readonly loadOriginal?: (() => Promise<LightboxOriginalLease>) | undefined;
  /** Optional element receiving focus when the lightbox closes. */
  readonly returnFocusTarget?: HTMLElement | null | undefined;
  /** Optional per-item override for inserting annotated exports into a composer. */
  readonly onInsert?: ((file: File) => boolean | void | Promise<boolean | void>) | null | undefined;
  /** Optional per-item override for replacing a draft attachment. */
  readonly onReplace?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
}

/** Request passed to `useImageLightboxGallery().openImage(...)`. */
export interface OpenLightboxImageRequest {
  readonly key?: string | undefined;
  readonly src?: string | undefined;
  readonly alt?: string | undefined;
  readonly fileName?: string | undefined;
  readonly filePath?: string | undefined;
  readonly returnFocusTarget?: HTMLElement | null | undefined;
  readonly fallbackEntry?: LightboxGalleryEntry | undefined;
}

/** Localized strings required by the conversation lightbox gallery. */
export interface ImageLightboxGalleryLabels extends ImageLightboxLabels {
  /** Accessible label / tooltip for the previous-image button. */
  readonly previous: string;
  /** Accessible label / tooltip for the next-image button. */
  readonly next: string;
  /** Loading status shown while a lazy image resolves. */
  readonly loading?: string | undefined;
  /** Error status shown when an image cannot be loaded. */
  readonly failed?: string | undefined;
  readonly retry?: string | undefined;
}

export interface ImageLightboxGalleryContextValue {
  /** Open the requested image inside the owning conversation's lightbox gallery. */
  openImage(request: OpenLightboxImageRequest): boolean;
}

const ImageLightboxGalleryContext = createContext<ImageLightboxGalleryContextValue | null>(null);

/** Read the enclosing conversation lightbox gallery, or `null` outside a provider. */
export function useImageLightboxGallery(): ImageLightboxGalleryContextValue | null {
  return useContext(ImageLightboxGalleryContext);
}

/** Deduplicate immediately adjacent identical entries while preserving chronological progression. */
export function dedupeAdjacentGalleryEntries(
  entries: readonly LightboxGalleryEntry[],
): LightboxGalleryEntry[] {
  const out: LightboxGalleryEntry[] = [];
  for (const entry of entries) {
    const prev = out.at(-1);
    if (prev !== undefined) {
      const sameKey = prev.key === entry.key;
      const prevUrl = prev.src !== "" ? normalizeLightboxImageUrl(prev.src) : "";
      const entryUrl = entry.src !== "" ? normalizeLightboxImageUrl(entry.src) : "";
      const sameUrl = prevUrl !== "" && entryUrl !== "" && prevUrl === entryUrl;
      const hasDistinctUrls = prevUrl !== "" && entryUrl !== "" && prevUrl !== entryUrl;
      const samePath =
        !hasDistinctUrls &&
        prev.filePath !== undefined &&
        entry.filePath !== undefined &&
        normalizeGalleryFilePath(prev.filePath) === normalizeGalleryFilePath(entry.filePath);
      if (sameKey || sameUrl || samePath) continue;
    }
    out.push(entry);
  }
  return out;
}

/** Find the best matching gallery index for an open request. */
export function findGalleryEntryIndex(
  entries: readonly LightboxGalleryEntry[],
  criteria: {
    readonly key?: string | undefined;
    readonly src?: string | undefined;
    readonly filePath?: string | undefined;
  },
): number {
  if (criteria.key !== undefined && criteria.key !== "") {
    const byKey = entries.findIndex((item) => item.key === criteria.key);
    if (byKey !== -1) return byKey;
  }
  if (criteria.filePath !== undefined && criteria.filePath !== "") {
    const normPath = normalizeGalleryFilePath(criteria.filePath);
    const byPath = entries.findIndex(
      (item) => item.filePath !== undefined && normalizeGalleryFilePath(item.filePath) === normPath,
    );
    if (byPath !== -1) return byPath;
  }
  if (criteria.src !== undefined && criteria.src !== "") {
    const normSrc = normalizeLightboxImageUrl(criteria.src);
    const bySrc = entries.findIndex(
      (item) => item.src !== "" && normalizeLightboxImageUrl(item.src) === normSrc,
    );
    if (bySrc !== -1) return bySrc;
  }
  return -1;
}

interface GallerySession {
  readonly items: readonly LightboxGalleryEntry[];
  readonly index: number;
  readonly openerFocusTarget: HTMLElement | null;
}

export interface ImageLightboxGalleryProviderProps {
  /** Optional conversation/room scope key; changing it closes any open lightbox session. */
  readonly scopeKey?: string | undefined;
  /** Owning conversation/timeline root element monitored for `dsh:open-image-lightbox` events. */
  readonly containerRef?: RefObject<HTMLElement | null> | undefined;
  /** Optional imperative handle allowing the provider's owner to open images directly. */
  readonly galleryRef?: MutableRefObject<ImageLightboxGalleryContextValue | null> | undefined;
  /** Lazily collect all gallery images from the loaded conversation/group context in order. */
  readonly collectItems: () => readonly LightboxGalleryEntry[];
  /** Safely resolve a local/workspace file path into a gallery entry using the owner's policy. */
  readonly resolveFilePath?: ((path: string) => LightboxGalleryEntry | undefined) | undefined;
  /** Localized lightbox, navigation, and annotator labels. */
  readonly labels: ImageLightboxGalleryLabels;
  /**
   * Default composer insertion handler for annotated exports.
   * Pass `null` to disable composer insertion; omit to route via `routeAnnotatedFileToComposer`.
   */
  readonly onInsertAnnotatedImage?:
    ((file: File) => boolean | void | Promise<boolean | void>) | null | undefined;
  readonly children: ReactNode;
}

export function ImageLightboxGalleryProvider({
  scopeKey,
  containerRef,
  galleryRef,
  collectItems,
  resolveFilePath,
  labels,
  onInsertAnnotatedImage,
  children,
}: ImageLightboxGalleryProviderProps): ReactNode {
  const [session, setSession] = useState<GallerySession | null>(null);
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [originalUrl, setOriginalUrl] = useState<string | null>(null);
  const [originalStatus, setOriginalStatus] = useState<"idle" | "loading" | "ready" | "failed">(
    "idle",
  );
  const [retryUrl, setRetryUrl] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);

  const collectItemsRef = useRef(collectItems);
  const resolveFilePathRef = useRef(resolveFilePath);
  const onInsertRef = useRef(onInsertAnnotatedImage);

  useEffect(() => {
    setSession(null);
  }, [scopeKey]);

  const openImage = useCallback((request: OpenLightboxImageRequest): boolean => {
    const collected = dedupeAdjacentGalleryEntries(collectItemsRef.current());
    const resolvedFromPath =
      request.filePath !== undefined && isLightboxRenderableImagePath(request.filePath)
        ? resolveFilePathRef.current?.(request.filePath)
        : undefined;

    const matchIndex = findGalleryEntryIndex(collected, {
      key: request.key ?? resolvedFromPath?.key,
      filePath: request.filePath ?? resolvedFromPath?.filePath,
      src: request.src ?? resolvedFromPath?.src,
    });

    const openerFocusTarget = request.returnFocusTarget ?? null;

    if (matchIndex !== -1) {
      const matched = collected[matchIndex]!;
      const nextSrc =
        request.src && request.src !== ""
          ? request.src
          : resolvedFromPath?.src && resolvedFromPath.src !== ""
            ? resolvedFromPath.src
            : matched.src;
      const nextLoadOriginal = request.fallbackEntry?.loadOriginal ?? matched.loadOriginal;
      const merged: LightboxGalleryEntry = {
        ...matched,
        src: nextSrc,
        thumbnailSrc: request.fallbackEntry?.thumbnailSrc ?? matched.thumbnailSrc,
        alt: request.alt && request.alt !== "" ? request.alt : matched.alt,
        fileName: request.fileName ?? matched.fileName,
        returnFocusTarget: openerFocusTarget ?? matched.returnFocusTarget,
        loadOriginal: nextLoadOriginal,
        loadUrl:
          nextSrc === "" && nextLoadOriginal !== undefined
            ? undefined
            : (request.fallbackEntry?.loadUrl ?? matched.loadUrl ?? resolvedFromPath?.loadUrl),
      };
      const items = collected.slice();
      items[matchIndex] = merged;
      setSession({ items, index: matchIndex, openerFocusTarget });
      return true;
    }

    const hasExplicitFallbackSource =
      request.fallbackEntry !== undefined &&
      (request.fallbackEntry.src !== "" ||
        request.fallbackEntry.loadUrl !== undefined ||
        request.fallbackEntry.loadOriginal !== undefined);

    const candidate: LightboxGalleryEntry | undefined = hasExplicitFallbackSource
      ? {
          ...request.fallbackEntry!,
          alt: request.alt && request.alt !== "" ? request.alt : request.fallbackEntry!.alt,
          fileName: request.fileName ?? request.fallbackEntry!.fileName,
          returnFocusTarget: openerFocusTarget ?? request.fallbackEntry!.returnFocusTarget,
        }
      : resolvedFromPath !== undefined
        ? {
            ...resolvedFromPath,
            alt: request.alt && request.alt !== "" ? request.alt : resolvedFromPath.alt,
            fileName: request.fileName ?? resolvedFromPath.fileName,
            returnFocusTarget: openerFocusTarget ?? resolvedFromPath.returnFocusTarget,
          }
        : request.fallbackEntry !== undefined
          ? {
              ...request.fallbackEntry,
              returnFocusTarget: openerFocusTarget ?? request.fallbackEntry.returnFocusTarget,
            }
          : request.src !== undefined && request.src !== ""
            ? {
                key: request.key ?? `url:${normalizeLightboxImageUrl(request.src)}`,
                src: request.src,
                alt: request.alt ?? lightboxImageNameOf(request.fileName ?? request.src),
                fileName: request.fileName ?? request.alt,
                filePath: request.filePath,
                returnFocusTarget: openerFocusTarget,
              }
            : undefined;

    if (candidate === undefined) return false;
    const items = [...collected, candidate];
    setSession({ items, index: items.length - 1, openerFocusTarget });
    return true;
  }, []);

  const close = useCallback(() => {
    setSession(null);
  }, []);

  const handlePrevious = useCallback(() => {
    setSession((current) => {
      if (current === null || current.items.length <= 1) return current;
      const nextIndex = (current.index - 1 + current.items.length) % current.items.length;
      return { ...current, index: nextIndex };
    });
  }, []);

  const handleNext = useCallback(() => {
    setSession((current) => {
      if (current === null || current.items.length <= 1) return current;
      const nextIndex = (current.index + 1) % current.items.length;
      return { ...current, index: nextIndex };
    });
  }, []);

  // Listen for scoped `dsh:open-image-lightbox` requests (e.g. from host extensions).
  // Always resolves paths through the owner's safe `resolveFilePath` policy.
  useEffect(() => {
    const container = containerRef?.current;
    if (container === null || container === undefined) return;
    const onOpenEvent = (rawEvent: Event): void => {
      if (!(rawEvent instanceof CustomEvent)) return;
      const detail = rawEvent.detail as OpenImageLightboxEventDetail | null | undefined;
      if (!detail || typeof detail.path !== "string" || detail.path.trim() === "") return;
      if (!isLightboxRenderableImagePath(detail.path)) return;
      const returnFocusTarget =
        detail.returnFocusTarget instanceof HTMLElement
          ? detail.returnFocusTarget
          : rawEvent.target instanceof HTMLElement
            ? rawEvent.target
            : null;
      const opened = openImage({
        filePath: detail.path,
        alt: typeof detail.alt === "string" ? detail.alt : undefined,
        fileName: typeof detail.fileName === "string" ? detail.fileName : undefined,
        returnFocusTarget,
      });
      if (opened) {
        rawEvent.preventDefault();
        rawEvent.stopPropagation();
      }
    };
    container.addEventListener(OPEN_IMAGE_LIGHTBOX_EVENT, onOpenEvent);
    return () => {
      container.removeEventListener(OPEN_IMAGE_LIGHTBOX_EVENT, onOpenEvent);
    };
  }, [containerRef, openImage]);

  const activeEntry = session !== null ? (session.items[session.index] ?? null) : null;
  const ensureOriginalRef = useRef<(() => Promise<string | null>) | null>(null);
  const ensureOriginalReady = useCallback(
    () => ensureOriginalRef.current?.() ?? Promise.resolve(null),
    [],
  );

  // Clear the previous slide's URLs before paint, even if the next lease is slow.
  useLayoutEffect(() => {
    setResolvedUrl(null);
    setOriginalUrl(null);
    setOriginalStatus("idle");
    setRetryUrl(null);
    setLoadFailed(false);
    ensureOriginalRef.current = null;
    if (activeEntry === null) return;

    let alive = true;
    let urlLease: LightboxOriginalLease | null = null;
    let originalLease: LightboxOriginalLease | null = null;
    let inFlightUrl: Promise<string | null> | null = null;
    let inFlightOriginal: Promise<string | null> | null = null;
    let resolvedLazyUrl: string | null = null;

    const startLazyUrlLoad = (): Promise<string | null> => {
      if (activeEntry.loadUrl === undefined) return Promise.resolve(null);
      if (resolvedLazyUrl !== null && resolvedLazyUrl !== "") {
        return Promise.resolve(resolvedLazyUrl);
      }
      if (inFlightUrl !== null) return inFlightUrl;
      setOriginalStatus("loading");
      setLoadFailed(false);
      const pending = activeEntry
        .loadUrl()
        .then((result) => {
          if (!alive) {
            if (typeof result !== "string") result.release();
            return null;
          }
          inFlightUrl = null;
          if (typeof result !== "string") {
            urlLease?.release();
            urlLease = result;
          }
          const url = typeof result === "string" ? result : result.url;
          resolvedLazyUrl = url !== "" ? url : null;
          setResolvedUrl(url);
          if (url === "" && !activeEntry.loadOriginal) {
            setOriginalStatus("failed");
            setLoadFailed(true);
            return null;
          }
          if (!activeEntry.loadOriginal) setOriginalStatus("ready");
          return url !== "" ? url : null;
        })
        .catch(() => {
          inFlightUrl = null;
          if (!alive) return null;
          if (!activeEntry.loadOriginal) {
            setOriginalStatus("failed");
            setLoadFailed(true);
          }
          return null;
        });
      inFlightUrl = pending;
      return pending;
    };

    const startOriginalLoad = (): Promise<string | null> => {
      if (activeEntry.loadOriginal === undefined) return Promise.resolve(null);
      if (originalLease !== null && originalLease.url !== "") {
        return Promise.resolve(originalLease.url);
      }
      if (inFlightOriginal !== null) return inFlightOriginal;
      setOriginalStatus("loading");
      setLoadFailed(false);
      const pendingOriginal = activeEntry
        .loadOriginal()
        .then((resolved) => {
          if (!alive) {
            resolved.release();
            return null;
          }
          inFlightOriginal = null;
          if (resolved.url === "") {
            resolved.release();
            setOriginalUrl(null);
            setOriginalStatus("failed");
            setLoadFailed(true);
            return null;
          }
          originalLease?.release();
          originalLease = resolved;
          setOriginalUrl(resolved.url);
          setOriginalStatus("ready");
          setLoadFailed(false);
          return resolved.url;
        })
        .catch(() => {
          inFlightOriginal = null;
          if (!alive) return null;
          // A usable preview still takes precedence over the error surface.
          setOriginalStatus("failed");
          setLoadFailed(true);
          return null;
        });
      inFlightOriginal = pendingOriginal;
      return pendingOriginal;
    };

    if (activeEntry.src === "" && activeEntry.loadUrl !== undefined) {
      ensureOriginalRef.current = startLazyUrlLoad;
      void startLazyUrlLoad();
    } else if (activeEntry.src === "" && !activeEntry.loadOriginal) {
      setOriginalStatus("failed");
      setLoadFailed(true);
    }

    if (activeEntry.loadOriginal !== undefined) {
      ensureOriginalRef.current = startOriginalLoad;
      void startOriginalLoad();
    } else if (activeEntry.src !== "") {
      ensureOriginalRef.current = () => {
        if (!alive) return Promise.resolve(null);
        const fresh = freshImageUrl(activeEntry.src, nextImageLoad());
        setLoadFailed(false);
        setRetryUrl(fresh !== activeEntry.src ? fresh : null);
        return Promise.resolve(fresh);
      };
    }

    return () => {
      alive = false;
      ensureOriginalRef.current = null;
      if (urlLease !== null) {
        urlLease.release();
        urlLease = null;
      }
      if (originalLease !== null) {
        originalLease.release();
        originalLease = null;
      }
    };
  }, [activeEntry, attempt]);

  const base = resolvedUrl ?? activeEntry?.src ?? "";
  const baseSrc = activeEntry?.loadOriginal ? (originalUrl ?? "") : base;
  const thumbnailSrc = activeEntry?.thumbnailSrc ?? (activeEntry?.loadOriginal ? base : undefined);
  const effectiveSrc = loadFailed ? "" : (retryUrl ?? baseSrc);

  const handleImageError = useCallback(() => {
    if (activeEntry === null) return;
    if (retryUrl === null && baseSrc !== "") {
      const fresh = freshImageUrl(baseSrc, nextImageLoad());
      if (fresh !== baseSrc) {
        setRetryUrl(fresh);
        return;
      }
    }
    setLoadFailed(true);
  }, [activeEntry, baseSrc, retryUrl]);

  const handleInsertAnnotated = useCallback(
    (file: File) => {
      const entryInsert = activeEntry?.onInsert;
      if (entryInsert === null) return false;
      if (entryInsert !== undefined) return entryInsert(file);
      const ownerInsert = onInsertRef.current;
      if (ownerInsert === null) return false;
      if (ownerInsert !== undefined) return ownerInsert(file);
      const candidateOrigin = activeEntry?.returnFocusTarget ?? session?.openerFocusTarget ?? null;
      const origin =
        candidateOrigin !== null && candidateOrigin.isConnected
          ? candidateOrigin
          : (containerRef?.current ?? candidateOrigin);
      return routeAnnotatedFileToComposer(file, origin);
    },
    [activeEntry, containerRef, session],
  );

  const insertDisabled =
    activeEntry?.onInsert === null ||
    (activeEntry?.onInsert === undefined && onInsertAnnotatedImage === null);

  const contextValue = useMemo<ImageLightboxGalleryContextValue>(
    () => ({ openImage }),
    [openImage],
  );
  useLayoutEffect(() => {
    collectItemsRef.current = collectItems;
    resolveFilePathRef.current = resolveFilePath;
    onInsertRef.current = onInsertAnnotatedImage;
    if (galleryRef !== undefined) {
      galleryRef.current = contextValue;
    }
  });

  const totalCount = session?.items.length ?? 0;
  const displayAlt = activeEntry?.alt ?? "";
  const fallbackNode = loadFailed ? (
    <div className={css.fallbackCard}>
      <span role="status">{labels.failed ?? "Image preview unavailable"}</span>
      <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>
        {labels.retry ?? "Retry"}
      </Button>
    </div>
  ) : (
    <div className={css.loading} role="status">
      <StateDot state="ongoing" size={20} inheritColor />
      {labels.loading}
    </div>
  );

  return (
    <ImageLightboxGalleryContext.Provider value={contextValue}>
      {children}
      <ImageLightbox
        open={session !== null && activeEntry !== null}
        src={effectiveSrc}
        thumbnailSrc={thumbnailSrc}
        alt={displayAlt}
        labels={labels}
        onClose={close}
        navigation={
          session !== null && totalCount > 1 && activeEntry !== null
            ? {
                itemKey: activeEntry.key,
                previousLabel: labels.previous,
                nextLabel: labels.next,
                counter: `${session.index + 1} / ${totalCount}`,
                onPrevious: handlePrevious,
                onNext: handleNext,
              }
            : undefined
        }
        original={
          session !== null && activeEntry !== null
            ? {
                fileName: activeEntry.fileName ?? activeEntry.alt,
                pending: originalStatus === "loading",
                failed: originalStatus === "failed" || loadFailed,
                ensureOriginalReady:
                  activeEntry.loadOriginal !== undefined ||
                  activeEntry.loadUrl !== undefined ||
                  loadFailed
                    ? ensureOriginalReady
                    : undefined,
              }
            : undefined
        }
        annotate={
          session !== null && activeEntry !== null && effectiveSrc !== ""
            ? {
                fileName: activeEntry.fileName ?? activeEntry.alt,
                onInsert: insertDisabled ? undefined : handleInsertAnnotated,
                onReplace: activeEntry.onReplace,
                ensureOriginalReady:
                  activeEntry.loadOriginal !== undefined ? ensureOriginalReady : undefined,
              }
            : undefined
        }
        fallback={fallbackNode}
        returnFocusTarget={session?.openerFocusTarget}
        onImageError={handleImageError}
      />
    </ImageLightboxGalleryContext.Provider>
  );
}
