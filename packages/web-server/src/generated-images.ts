import { createHash } from "node:crypto";
import type { ChItem, ChThreadView } from "./ch-thread-view.ts";
import { deferredAttachment } from "./deferred-images.ts";
import { RpcError } from "./transport.ts";
import { inspectImage, WEB_IMAGE_LIMITS, type WebImageRef } from "./web-images.ts";

export const GENERATED_IMAGE_PREFIX = "generated-image:";

interface ImageMetadata {
  result: string;
  offset: number;
  ref: WebImageRef;
  fingerprint: string;
}

// Reconciliation and the final fingerprint pass can project the same Item twice.
// Keep only metadata and a reference to the immutable string, never decoded bytes.
const metadata = new WeakMap<ChItem, ImageMetadata>();

function inspectResult(item: ChItem): ImageMetadata | undefined {
  if (item.type !== "imageGeneration" || item.status !== "completed" || item.failure) return;
  const result = item.result;
  if (typeof result !== "string" || !result) return;
  const cached = metadata.get(item);
  if (cached?.result === result) return cached;
  const header = /^data:(image\/(?:png|jpeg|webp|gif));base64,/u.exec(result);
  const offset = header?.[0].length ?? 0;
  const length = result.length - offset;
  if (!length || length % 4 || length > 4 * Math.ceil(WEB_IMAGE_LIMITS.maxImageBytes / 3)) return;
  const encoded = result.slice(offset);
  try {
    // Buffer accepts malformed padding, whitespace and URL-safe base64 by default.
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > WEB_IMAGE_LIMITS.maxImageBytes || bytes.toString("base64") !== encoded)
      return;
    const { ref, leaf } = inspectImage(bytes, header?.[1]);
    const entry = { result, offset, ref, fingerprint: leaf };
    metadata.set(item, entry);
    return entry;
  } catch {
    // A damaged result must not prevent the rest of the history from opening.
    return;
  }
}

function imageId(threadId: string, turnId: string, itemId: string, fingerprint: string): string {
  const key = JSON.stringify([threadId, turnId, itemId, fingerprint]);
  return GENERATED_IMAGE_PREFIX + createHash("sha256").update(key).digest("hex");
}

export function projectGeneratedImage(threadId: string, turnId: string, item: ChItem) {
  if (item.imageRef && !item.result) return deferredAttachment(threadId, item, turnId);
  const result = inspectResult(item);
  if (!result) return;
  const { ref, fingerprint } = result;
  const attachmentId = imageId(threadId, turnId, item.id, fingerprint);
  return {
    ...ref,
    attachmentId,
    name: `generated-${fingerprint.slice(0, 12)}.${fingerprint.split(".")[1]}`,
    fingerprint,
  };
}

/** Require both the displayed attachment and matching bytes in the current native history. */
export function readGeneratedImageBytes<
  Ref extends WebImageRef & { name: string; fingerprint?: string },
>(view: ChThreadView, expected: Ref | undefined): { attachment: Ref; bytes: Buffer; etag: string } {
  if (expected?.fingerprint) {
    for (const turn of view.thread.turns) {
      for (const item of turn.items) {
        if (
          item.type !== "imageGeneration" ||
          imageId(view.thread.id, turn.id, item.id, expected.fingerprint) !== expected.attachmentId
        )
          continue;
        const image = inspectResult(item);
        if (image?.fingerprint === expected.fingerprint) {
          return {
            attachment: expected,
            bytes: Buffer.from(image.result.slice(image.offset), "base64"),
            etag: `"${image.fingerprint}"`,
          };
        }
      }
    }
  }
  throw new RpcError("session/attachment-not-found", "The referenced image is unavailable.");
}

/** Require both the displayed attachment and matching bytes in the current native history. */
export function readGeneratedImage(
  view: ChThreadView,
  expected: (WebImageRef & { name: string; fingerprint?: string }) | undefined,
) {
  const { attachment, bytes } = readGeneratedImageBytes(view, expected);
  return { attachment, data: bytes.toString("base64") };
}
