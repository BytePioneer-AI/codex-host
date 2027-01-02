/**
 * Shared HTTP image preview query/header protocol for server-generated thumbnails
 * across controlled image routes (`/api/file`, `/api/remote-peer/file`,
 * `/api/codexhost/groups/image`, `/api/session-attachment`).
 */

export const IMAGE_PREVIEW_QUERY_PARAM = "imagePreview";
export const IMAGE_PREVIEW_THUMBNAIL_VALUE = "thumbnail";
export const IMAGE_PREVIEW_WIDTH_PARAM = "previewWidth";
export const IMAGE_PREVIEW_RESPONSE_HEADER = "x-codexhost-image-preview";

/**
 * Append optional `imagePreview=thumbnail&previewWidth=<physicalPx>` parameters
 * to a controlled same-origin URL without mutating the caller's original URL.
 */
export function buildImagePreviewThumbnailUrl(resourceUrl: string, previewWidthPx: number): string {
  const normalizedWidth = Math.max(1, Math.round(previewWidthPx));
  try {
    const parsed = new URL(resourceUrl);
    parsed.searchParams.set(IMAGE_PREVIEW_QUERY_PARAM, IMAGE_PREVIEW_THUMBNAIL_VALUE);
    parsed.searchParams.set(IMAGE_PREVIEW_WIDTH_PARAM, String(normalizedWidth));
    return parsed.href;
  } catch {
    return resourceUrl;
  }
}

/**
 * Strip preview-only query parameters so cache identity keys and lightbox
 * original requests always target the canonical original image URL.
 */
export function stripImagePreviewParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (
      !parsed.searchParams.has(IMAGE_PREVIEW_QUERY_PARAM) &&
      !parsed.searchParams.has(IMAGE_PREVIEW_WIDTH_PARAM)
    ) {
      return rawUrl;
    }
    parsed.searchParams.delete(IMAGE_PREVIEW_QUERY_PARAM);
    parsed.searchParams.delete(IMAGE_PREVIEW_WIDTH_PARAM);
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

/**
 * True only when the server explicitly signals that the HTTP body is a real
 * server-generated thumbnail variant (`X-CodexHost-Image-Preview: thumbnail`).
 * Absent or other header values mean the server returned the original asset
 * (e.g. legacy Host, animated image, SVG, or already-small image).
 */
export function isServerImageThumbnailResponse(
  headers: Pick<Headers, "get"> | null | undefined,
): boolean {
  const raw = headers?.get?.(IMAGE_PREVIEW_RESPONSE_HEADER);
  return typeof raw === "string" && raw.trim().toLowerCase() === IMAGE_PREVIEW_THUMBNAIL_VALUE;
}
