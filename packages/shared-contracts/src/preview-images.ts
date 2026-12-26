import { z } from "zod";

export const PREVIEW_IMAGE_PATH_PREFIX = "/api/preview-images/";
export const PREVIEW_IMAGE_REGISTER_PATH = `${PREVIEW_IMAGE_PATH_PREFIX}register`;
export const PREVIEW_IMAGE_ACTIVATE_PATH = `${PREVIEW_IMAGE_PATH_PREFIX}activate`;
export const PREVIEW_IMAGE_RELEASE_PATH = `${PREVIEW_IMAGE_PATH_PREFIX}release`;
export const PREVIEW_IMAGE_COOKIE_NAME = "__Secure-codexhost_preview";
export const PREVIEW_IMAGE_COOKIE_PATH = PREVIEW_IMAGE_PATH_PREFIX;

export const PREVIEW_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const PREVIEW_IMAGE_MAX_HANDLES = 64;
export const PREVIEW_IMAGE_MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
export const PREVIEW_IMAGE_MAX_PREVIEWS_PER_CREDENTIAL = 16;
export const PREVIEW_IMAGE_MAX_GLOBAL_BYTES = 128 * 1024 * 1024;

export const PREVIEW_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
] as const;
export type PreviewImageMediaType = (typeof PREVIEW_IMAGE_MEDIA_TYPES)[number];

export const PREVIEW_IMAGE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/u;
export const previewImageIdSchema = z.string().regex(PREVIEW_IMAGE_ID_PATTERN);

export const previewImageRegisterResponseSchema = z.object({
  id: previewImageIdSchema,
  /** One-time ticket redeemed inside a trusted opaque sandbox to set the Partitioned cookie. */
  ticket: previewImageIdSchema,
  /** SHA-256 hex of the canonical cookie token; lets clients reuse one activation per token. */
  tokenKey: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type PreviewImageRegisterResponse = z.infer<typeof previewImageRegisterResponseSchema>;

export const previewImageReleaseRequestSchema = z.object({
  previewId: previewImageIdSchema,
});
export type PreviewImageReleaseRequest = z.infer<typeof previewImageReleaseRequestSchema>;

export const previewImageErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export const PREVIEW_IMAGE_INSECURE_CONTEXT_CODE = "preview-image/insecure-context";
export const PREVIEW_IMAGE_TOO_MANY_PREVIEWS_CODE = "preview-image/too-many-previews";
