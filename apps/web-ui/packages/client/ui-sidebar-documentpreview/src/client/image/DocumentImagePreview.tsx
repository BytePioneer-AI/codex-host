/** Read-only document image viewer. The caller owns file access, labels and zoom persistence. */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { LoadingIndicator } from "../LoadingIndicator.tsx";
import { ZoomViewport, zoomSurfaceClass, type ZoomViewportProps } from "../zoom/ZoomViewport.tsx";
import type { ZoomLabels } from "../zoom/types.ts";
import css from "./ImageBody.module.css";

export { FIT_WIDTH, type ZoomPreference } from "../zoom/types.ts";

const IMAGE_MEDIA_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
} as const;

type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[keyof typeof IMAGE_MEDIA_TYPES];

/**
 * Resolve a supported filename to the media type assigned to its Blob.
 * @param path - decoded workspace file path.
 * @returns the image media type, or undefined for an unregistered suffix.
 */
export function imageMediaType(path: string): ImageMediaType | undefined {
  const normalized = path.replaceAll("\\", "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const extension = name.slice(name.lastIndexOf(".") + 1) as keyof typeof IMAGE_MEDIA_TYPES;
  return Object.hasOwn(IMAGE_MEDIA_TYPES, extension) ? IMAGE_MEDIA_TYPES[extension] : undefined;
}

interface ImageBytes {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly mediaType: ImageMediaType;
}

interface ImageViewProps extends Pick<
  ZoomViewportProps,
  "preference" | "onPreference" | "signal" | "scrollportRef"
> {
  readonly labels: ZoomLabels & {
    readonly alt: string;
    readonly loading: string;
    readonly failed: string;
  };
}

export type DocumentImagePreviewProps = ImageBytes & ImageViewProps;

/** Render complete image bytes, releasing the Blob URL on replacement or unmount. */
export function DocumentImagePreview({
  data,
  mediaType,
  ...view
}: DocumentImagePreviewProps): ReactNode {
  const [source, setSource] = useState<ImageBytes & { readonly url: string | undefined }>();

  useEffect(() => {
    let url: string;
    try {
      url = URL.createObjectURL(new Blob([data], { type: mediaType }));
    } catch {
      setSource({ data, mediaType, url: undefined });
      return;
    }
    setSource({ data, mediaType, url });
    return () => URL.revokeObjectURL(url);
  }, [data, mediaType]);

  if (source?.data !== data || source.mediaType !== mediaType) {
    return <LoadingIndicator label={view.labels.loading} />;
  }
  if (source.url === undefined)
    return (
      <p className={css.status} role="alert">
        {view.labels.failed}
      </p>
    );
  return <LoadedImage key={source.url} url={source.url} {...view} />;
}

/** SVG stays in the browser's static image mode because its bytes only reach an img Blob URL. */
function LoadedImage({
  url,
  labels,
  ...viewport
}: ImageViewProps & { readonly url: string }): ReactNode {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [width, setWidth] = useState<number>();
  return (
    <ZoomViewport
      {...viewport}
      touchZoom
      intrinsicWidth={width}
      horizontalInset={24}
      labels={labels}
    >
      <div className={css.frame} data-image-preview>
        {state === "loading" && <LoadingIndicator label={labels.loading} />}
        {state === "failed" && (
          <p className={css.status} role="alert">
            {labels.failed}
          </p>
        )}
        <div
          className={`${css.surface} ${zoomSurfaceClass}`}
          data-document-zoom-surface
          style={{ "--document-zoom-width": `${width ?? 0}px` } as CSSProperties}
          hidden={state !== "ready"}
        >
          <img
            className={css.image}
            src={url}
            alt={labels.alt}
            decoding="async"
            draggable={false}
            referrerPolicy="no-referrer"
            onLoad={(event) => {
              setWidth(event.currentTarget.naturalWidth);
              setState("ready");
            }}
            onError={() => {
              setState("failed");
            }}
          />
        </div>
      </div>
    </ZoomViewport>
  );
}
