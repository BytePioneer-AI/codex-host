/** Browser-safe attachment ID layout shared by Host, Web, and Desktop contracts. */
export const WEB_FILE_ATTACHMENT_PREFIX = "web-file:";
export const WEB_IMAGE_ATTACHMENT_PREFIX = "web-image:";
export const WEB_FILE_ATTACHMENT_HASH_LENGTH = 64;
export const WEB_FILE_ATTACHMENT_NAME_MAX_BYTES = 160;
/** Worst-case encodeURIComponent: every UTF-8 byte becomes one `%XX` triplet. */
export const WEB_FILE_ATTACHMENT_ID_MAX_LENGTH =
  WEB_FILE_ATTACHMENT_PREFIX.length +
  WEB_FILE_ATTACHMENT_HASH_LENGTH +
  1 +
  WEB_FILE_ATTACHMENT_NAME_MAX_BYTES * 3;
