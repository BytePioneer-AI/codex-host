/** Image attachments of the Side Chat composer: intake rules, wire encoding, and rejection copy. */
import type { RelatedSideChatImage } from "@codexhost/shared-contracts";
import { relatedSideChatImageMediaTypes } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { bytesToBase64, randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import { RelatedThreadsApiError } from "./related-threads-api.ts";

/** Browser-owned image waiting in the Side Chat composer. */
export interface SideChatImageDraft {
  readonly id: string;
  readonly file: File;
  /** Object URL of the file for the thumbnail; empty where the runtime cannot mint one. */
  readonly previewUrl: string;
}

/** Whether a browser file is a raster image a Side Chat can send. */
export function isSideChatImage(file: Pick<File, "type">): boolean {
  return (relatedSideChatImageMediaTypes as readonly string[]).includes(file.type);
}

/** The image files a clipboard carries, such as a screenshot or a copied image file. */
export function clipboardImageFiles(items: ArrayLike<DataTransferItem>): File[] {
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/** Describe a picked, pasted, or dropped image file. */
export function createSideChatImageDraft(file: File): SideChatImageDraft {
  return {
    id: randomUUID(),
    file,
    previewUrl: typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : "",
  };
}

/** Release a draft thumbnail's object URL once no composer shows it. */
export function releaseSideChatImageDraft(draft: SideChatImageDraft): void {
  if (draft.previewUrl && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(draft.previewUrl);
  }
}

/** Encode an image file for the send request. Size and byte checks stay with the Web Host. */
export async function encodeSideChatImage(
  file: Pick<File, "arrayBuffer" | "type">,
): Promise<RelatedSideChatImage> {
  return {
    data: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
    mediaType: file.type as RelatedSideChatImage["mediaType"],
  };
}

/** `details.reason` of a Web Host image rejection, when that is what failed the send. */
export function sideChatImageRejectionReason(error: unknown): string | undefined {
  if (!(error instanceof RelatedThreadsApiError) || error.code !== "session/attachment-invalid") {
    return undefined;
  }
  const { details } = error;
  if (typeof details !== "object" || details === null || !("reason" in details)) return undefined;
  const reason = (details as { reason: unknown }).reason;
  return typeof reason === "string" ? reason : undefined;
}

/**
 * Composer banner text for a failed Side Chat send. A rejected image names its reason;
 * every other failure keeps the message the Web Host or Harness reported.
 */
export function sideChatSendErrorMessage(
  error: unknown,
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
  fallback: string,
): string {
  const reason = sideChatImageRejectionReason(error);
  if (reason === undefined) {
    return error instanceof Error && error.message ? error.message : fallback;
  }
  switch (reason) {
    case "INVALID_IMAGE":
    case "IMAGE_TYPE_MISMATCH":
      return t("sidechat.composer.imageUnsupportedType");
    case "IMAGE_TOO_LARGE":
      return t("sidechat.composer.imageFileTooLarge");
    case "IMAGES_TOO_LARGE":
      return t("sidechat.composer.imagesTooLarge");
    case "TOO_MANY_IMAGES":
      return t("sidechat.composer.imageTooMany");
    case "IMAGE_TOO_MANY_PIXELS":
      return t("sidechat.composer.imageTooManyPixels");
    default:
      return t("sidechat.composer.imageSendFailed", { reason });
  }
}
