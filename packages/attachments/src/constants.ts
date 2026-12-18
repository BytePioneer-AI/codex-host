/** Layout and format constants shared by Web uploads and Host group attachments. */
export const WEB_FILE_ATTACHMENT_PREFIX = "web-file:";
export const WEB_IMAGE_ATTACHMENT_PREFIX = "web-image:";

export const WEB_IMAGE_LIMITS = {
  maxImageBytes: 50 * 1024 * 1024,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 50 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
};
export const ATTACHMENT_DATA_DIRECTORY = "attachments";
export const ATTACHMENT_IMAGE_DIRECTORY = "images";
export const ATTACHMENT_FILE_DIRECTORY = "files";
export const ATTACHMENT_UPLOAD_DIRECTORY = "uploads";
