import { createHash } from "node:crypto";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThreadView } from "./ch-thread-view.ts";
import type { AuthorizedImageRef } from "./ch-attachments.ts";
import { RpcError } from "./transport.ts";
import { inspectImage, WEB_IMAGE_LIMITS } from "./web-images.ts";

export const DEFERRED_IMAGE_PREFIX = "deferred-image:";
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function imagePosition(value: unknown, generatedTurn?: string) {
  if (!record(value) || !record(value.imageRef)) return;
  const { turnId, itemId, index, sourceKey } = value.imageRef;
  if (
    typeof turnId !== "string" ||
    !turnId ||
    typeof itemId !== "string" ||
    !itemId ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0
  )
    return;
  if (generatedTurn !== undefined) {
    if (
      value.type !== "imageGeneration" ||
      value.status !== "completed" ||
      value.failure ||
      value.id !== itemId ||
      turnId !== generatedTurn ||
      index !== 0 ||
      value.result
    )
      return;
  } else if (value.type !== "image" || value.url) return;
  return { turnId, itemId, index, ...(typeof sourceKey === "string" ? { sourceKey } : {}) };
}

export function deferredAttachment(threadId: string, value: unknown, generatedTurn?: string) {
  const position = imagePosition(value, generatedTurn);
  if (!position || !record(value) || !record(value.imageRef)) return;
  const key = JSON.stringify([threadId, value.type, position]);
  const digest = createHash("sha256").update(key).digest("hex");
  const dimension = (n: unknown) =>
    typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 64;
  return {
    attachmentId: DEFERRED_IMAGE_PREFIX + digest,
    name: generatedTurn ? "generated-" + digest.slice(0, 12) : "image",
    bytes: 0,
    mediaType: "image/png",
    width: dimension(value.imageRef.width),
    height: dimension(value.imageRef.height),
  };
}

// 只允许用当前会话中实际展示的条目定位图片，禁止把浏览器提供的路径或坐标转发给原生接口。
export async function readDeferredImage(
  host: ChHostClient,
  view: ChThreadView,
  expected: AuthorizedImageRef,
) {
  const { id: threadId, turns } = view.thread;
  for (const turn of turns) {
    for (const item of turn.items) {
      const generated = item.type === "imageGeneration";
      const content = generated
        ? [item]
        : item.type === "userMessage" && Array.isArray(item.content)
          ? item.content
          : [];
      for (const [index, value] of content.entries()) {
        const generatedTurn = generated ? turn.id : undefined;
        const position = imagePosition(value, generatedTurn);
        if (
          !position ||
          position.turnId !== turn.id ||
          position.itemId !== item.id ||
          position.index !== index ||
          deferredAttachment(threadId, value, generatedTurn)?.attachmentId !== expected.attachmentId
        )
          continue;
        const response = await host.request<{ result?: string; url?: string }>(
          "thread/images/read",
          { threadId, ...position },
        );
        const raw = generated ? response.result : response.url;
        if (
          typeof raw !== "string" ||
          raw.length > Math.ceil(WEB_IMAGE_LIMITS.maxImageBytes / 3) * 4 + 64
        )
          break;
        const header = /^data:(image\/(?:png|jpeg|webp|gif));base64,/u.exec(raw);
        const encoded = raw.slice(header?.[0].length ?? 0);
        const bytes = Buffer.from(encoded, "base64");
        if (!encoded || bytes.toString("base64") !== encoded) break;
        const image = inspectImage(bytes, header?.[1]);
        return {
          attachment: {
            ...expected,
            ...image.ref,
            attachmentId: expected.attachmentId,
            fingerprint: image.leaf,
          },
          bytes,
          etag: '"' + image.leaf + '"',
        };
      }
    }
  }
  throw new RpcError("session/attachment-not-found", "The referenced image is unavailable.");
}
