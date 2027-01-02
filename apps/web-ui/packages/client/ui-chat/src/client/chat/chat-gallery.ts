/**
 * Conversation-wide lightbox gallery collector for single-chat views.
 * Scans the entire loaded Chat snapshot (`order` + `nodeStore`), pending submissions,
 * and pending steering items in chronological order—including rows currently outside
 * the TanStack virtual viewport—so Left/Right navigation moves across all context images.
 */

import type {
  AssistantBlock,
  MessageImageLoader,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import type { PendingSubmission } from "@deepseek-ai/dsh-api-session-controller/client";
import {
  extractMarkdownImages,
  isLightboxRenderableImagePath,
  lightboxImageNameOf,
  normalizeLightboxImageUrl,
  type LightboxGalleryEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { isSettledTool } from "../contract/chat-nodes.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";

type ImageAttachmentRef = Parameters<MessageImageLoader>[0];

function isImageAttachmentRef(value: unknown): value is ImageAttachmentRef {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { readonly attachmentId?: unknown; readonly mediaType?: unknown };
  return (
    typeof candidate.attachmentId === "string" &&
    candidate.attachmentId !== "" &&
    typeof candidate.mediaType === "string" &&
    candidate.mediaType.startsWith("image/")
  );
}

function entryFromAttachment(
  attachment: ImageAttachmentRef,
  loadImage: MessageImageLoader,
  fallbackLabel: string,
): LightboxGalleryEntry {
  const peeked = loadImage.peek?.(attachment) ?? "";
  const label = attachment.name || fallbackLabel;
  const hasLoadOriginal = typeof loadImage.loadOriginal === "function";
  return {
    key: `att:${attachment.attachmentId}`,
    src: peeked,
    alt: label,
    fileName: label,
    loadUrl:
      peeked !== "" || hasLoadOriginal ? undefined : (options) => loadImage(attachment, options),
    loadOriginal: hasLoadOriginal
      ? (options) => loadImage.loadOriginal!(attachment, options)
      : undefined,
  };
}

function collectContentBlockImages(
  blocks: readonly unknown[],
  loadImage: MessageImageLoader,
  fallbackLabel: string,
  out: LightboxGalleryEntry[],
): void {
  for (const raw of blocks) {
    if (typeof raw !== "object" || raw === null) continue;
    const block = raw as { readonly type?: unknown; readonly attachment?: unknown };
    if (block.type === "image" && isImageAttachmentRef(block.attachment)) {
      out.push(entryFromAttachment(block.attachment, loadImage, fallbackLabel));
    }
  }
}

function collectToolBlockImages(
  block: { readonly content?: unknown; readonly children?: readonly unknown[] },
  loadImage: MessageImageLoader,
  fallbackLabel: string,
  out: LightboxGalleryEntry[],
): void {
  if (Array.isArray(block.content)) {
    collectContentBlockImages(block.content, loadImage, fallbackLabel, out);
  }
  if (Array.isArray(block.children)) {
    for (const child of block.children) {
      if (typeof child === "object" && child !== null) {
        collectToolBlockImages(
          child as { readonly content?: unknown; readonly children?: readonly unknown[] },
          loadImage,
          fallbackLabel,
          out,
        );
      }
    }
  }
}

function collectAssistantBlockImages(
  blocks: readonly AssistantBlock[],
  loadImage: MessageImageLoader,
  resolveFileImage: (path: string) => string | undefined,
  resolvePathImage: (destination: string) => string | undefined,
  fallbackLabel: string,
  out: LightboxGalleryEntry[],
): void {
  for (const block of blocks) {
    if (block.kind === "image" || block.kind === "viewed-images") {
      out.push(entryFromAttachment(block.attachment, loadImage, fallbackLabel));
    } else if (block.kind === "text" && block.text !== "") {
      const extracted = extractMarkdownImages(block.text, {
        resolveFileImage,
        resolvePathImage,
        includeFileLinks: true,
      });
      for (const item of extracted) {
        out.push({
          key: `url:${normalizeLightboxImageUrl(item.src)}`,
          src: item.src,
          alt: item.alt,
          fileName: item.fileName,
          ...(item.filePath !== undefined ? { filePath: item.filePath } : {}),
        });
      }
    }
  }
}

export interface CollectChatGalleryOptions {
  readonly order: readonly string[];
  readonly nodeStore: ChatSnapshot["nodes"];
  readonly pendingSubmissions: readonly PendingSubmission[];
  readonly inboxSteering: readonly InboxState["next-step"][number][];
  readonly loadImage: MessageImageLoader;
  readonly resolveFileImage: (path: string) => string | undefined;
  readonly resolvePathImage: (destination: string) => string | undefined;
  readonly fallbackLabel: string;
}

/**
 * Collect every image across the loaded single-chat transcript in chronological order:
 * user/steering attachments, assistant image & viewed-images blocks, settled tool image outputs,
 * Markdown embedded images, renderable local image links, and pending local submission previews.
 */
export function collectChatLightboxEntries({
  order,
  nodeStore,
  pendingSubmissions,
  inboxSteering,
  loadImage,
  resolveFileImage,
  resolvePathImage,
  fallbackLabel,
}: CollectChatGalleryOptions): LightboxGalleryEntry[] {
  const out: LightboxGalleryEntry[] = [];

  for (const key of order) {
    const node = nodeStore.get(key);
    if (node === undefined) continue;
    if (node.kind === "user" || node.kind === "steering") {
      const content = (node.data as { readonly content?: readonly unknown[] }).content;
      if (Array.isArray(content)) {
        collectContentBlockImages(content, loadImage, fallbackLabel, out);
      }
    } else if (node.kind === "assistant-step") {
      const blocks = (node.data as { readonly blocks?: readonly AssistantBlock[] }).blocks;
      if (Array.isArray(blocks)) {
        collectAssistantBlockImages(
          blocks,
          loadImage,
          resolveFileImage,
          resolvePathImage,
          fallbackLabel,
          out,
        );
      }
    } else if (node.kind === "tool") {
      const root = (node.data as { readonly root?: Parameters<typeof isSettledTool>[0] }).root;
      if (root !== undefined && isSettledTool(root)) {
        collectToolBlockImages(root, loadImage, fallbackLabel, out);
      }
    }
  }

  for (const item of inboxSteering) {
    if (Array.isArray(item.content)) {
      collectContentBlockImages(item.content, loadImage, fallbackLabel, out);
    }
  }

  for (const submission of pendingSubmissions) {
    for (const attachment of submission.attachments) {
      if (attachment.type !== "image") continue;
      const previewUrl = attachment.value.previewUrl;
      if (!previewUrl) continue;
      const label = attachment.value.name || fallbackLabel;
      out.push({
        key: `preview:${previewUrl}`,
        src: previewUrl,
        alt: label,
        fileName: label,
      });
    }
  }

  return out;
}

/** Resolve one workspace/local image path into a safe single-chat lightbox gallery entry. */
export function resolveChatGalleryFileEntry(
  rawPath: string,
  resolveFileImage: (path: string) => string | undefined,
): LightboxGalleryEntry | undefined {
  if (!isLightboxRenderableImagePath(rawPath)) return undefined;
  const src = resolveFileImage(rawPath);
  if (src === undefined || src === "") return undefined;
  const name = lightboxImageNameOf(rawPath);
  return {
    key: `url:${normalizeLightboxImageUrl(src)}`,
    src,
    alt: name,
    fileName: name,
    filePath: rawPath,
  };
}
