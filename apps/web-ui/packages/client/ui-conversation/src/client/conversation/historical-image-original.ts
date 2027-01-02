/**
 * Full-resolution original attachment reads and persistent
 * cache key helpers shared by `HistoricalImageCache`.
 */
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { SessionBinding } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { bytesToBase64 } from "@deepseek-ai/dsh-util-crypto";
import {
  createAbortError,
  currentImageCacheHostIdentity,
  normalizePositiveBytes,
  type BoundedImageDecodeQueue,
} from "@deepseek-ai/dsh-client-ui-primitives";

const DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES = 512 * 1024;

export interface HistoricalOriginalImageOptions {
  readonly signal?: AbortSignal | undefined;
}

export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function attachmentFingerprintOf(attachment: ImageAttachmentRef): string {
  const raw = (attachment as { readonly fingerprint?: unknown }).fingerprint;
  return typeof raw === "string" ? raw.trim() : "";
}

export function buildPersistentAttachmentKey(
  sessionId: SessionId,
  attachment: ImageAttachmentRef,
  targetWidthSpec: number,
): string {
  const hostIdentity = currentImageCacheHostIdentity();
  const fingerprint = attachmentFingerprintOf(attachment);
  return [
    "session-attachment",
    hostIdentity,
    sessionId,
    attachment.attachmentId,
    fingerprint,
    String(targetWidthSpec),
  ].join("\0");
}

export function originalDimsOf(attachment: ImageAttachmentRef): {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
} {
  const candidate = (
    attachment as {
      readonly originalDimensions?: { readonly width?: number; readonly height?: number };
    }
  ).originalDimensions;
  return candidate ?? {};
}

export function toBlobPart(data: Uint8Array): BlobPart {
  if (data.buffer instanceof ArrayBuffer) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return Uint8Array.from(data);
}

export function readHistoricalOriginal(
  session: SessionBinding["session"],
  attachment: ImageAttachmentRef,
  decodeQueue: BoundedImageDecodeQueue,
  signal: AbortSignal,
): Promise<string> {
  const estimatedBytes =
    normalizePositiveBytes(attachment.bytes) || DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES;
  return decodeQueue.runWithRawByteBudget(estimatedBytes, signal, async (budgetLease) => {
    const result = await session.readAttachment(attachment.attachmentId, { signal });
    if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    if (signal.aborted) throw createAbortError(signal);
    const { data, attachment: meta } = result.value;
    budgetLease.adjust(data.byteLength);
    return typeof URL.createObjectURL !== "function"
      ? `data:${meta.mediaType};base64,${bytesToBase64(data)}`
      : URL.createObjectURL(new Blob([toBlobPart(data)], { type: meta.mediaType }));
  });
}
