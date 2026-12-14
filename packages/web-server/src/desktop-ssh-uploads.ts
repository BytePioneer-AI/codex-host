import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { remotePeerPromptParamsSchema } from "@codexhost/shared-contracts";
import type { SshFileEndpoint } from "./desktop-ssh-files.ts";
import { filePrompt } from "./native-user-input.ts";
import type { RemotePeerAttachments } from "./remote-peer-attachments.ts";
import { RpcError } from "./transport.ts";
import { DEFAULT_MAX_WEB_FILE_RECEIPTS, WEB_FILE_RECEIPT_TTL_MS } from "./web-files.ts";
import { WEB_IMAGE_LIMITS } from "./web-images.ts";

interface Receipt {
  sessionId: string;
  epoch: string;
  expiresAt: number;
  path: string;
  name: string;
  image: boolean;
  bytes: number;
  submitting?: boolean;
}

function invalid(): never {
  throw new RpcError("session/attachment-invalid", "Upload the file again for this SSH session.", {
    reason: "FILE_NOT_STAGED",
  });
}

/** Keep delivery on Desktop. A newly started Desktop Thread may not have a rollout
 * the remote Web service can resume. Only the bytes go through the file service. */
export class DesktopSshUploads {
  private readonly receipts = new Map<string, Receipt>();

  async upload(
    attachments: RemotePeerAttachments,
    endpoint: SshFileEndpoint,
    sessionId: string,
    epoch: string,
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
    imageMediaType?: string,
    contentLength?: number,
  ) {
    const hash = createHash("sha256");
    let bytes = 0;
    async function* measured() {
      for await (const chunk of chunks) {
        bytes += chunk.byteLength;
        hash.update(chunk);
        yield chunk;
      }
    }
    const { file } = await attachments.upload(
      endpoint,
      { scope: randomUUID() },
      measured(),
      name,
      imageMediaType,
      contentLength,
    );
    // v1 WebFiles/WebImages store content by digest relative to the handshake's Web data directory.
    // Derive a path only from a verified upload response, never from the browser's prompt.
    const digest = hash.digest("hex");
    const image = imageMediaType !== undefined;
    const root = endpoint.dataDir;
    if (
      !posix.isAbsolute(root) ||
      root.startsWith("//") ||
      /[\\\u0000-\u001f\u007f]/u.test(root) ||
      file.bytes !== bytes ||
      (contentLength !== undefined && bytes !== contentLength)
    )
      invalid();
    let path: string;
    if (image) {
      const leaf = file.attachmentId.slice("web-image:".length);
      if (
        !file.attachmentId.startsWith("web-image:") ||
        !leaf.startsWith(digest) ||
        !/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/u.test(leaf)
      )
        invalid();
      path = posix.join(root, "attachments/images", leaf);
    } else {
      if (
        !file.name ||
        file.name === "." ||
        file.name === ".." ||
        /[\\/\u0000-\u001f\u007f]/u.test(file.name) ||
        file.attachmentId !== `web-file:${digest}/${encodeURIComponent(file.name)}`
      )
        invalid();
      path = posix.join(root, "attachments/files", digest, file.name);
    }
    const now = Date.now();
    for (const [id, receipt] of this.receipts) {
      if (receipt.expiresAt > now && this.receipts.size < DEFAULT_MAX_WEB_FILE_RECEIPTS) break;
      this.receipts.delete(id);
    }
    const receiptId = randomUUID();
    this.receipts.set(receiptId, {
      sessionId,
      epoch,
      expiresAt: now + WEB_FILE_RECEIPT_TTL_MS,
      path,
      name: file.name,
      image,
      bytes,
    });
    return { receiptId, file };
  }

  async submit(
    sessionId: string,
    epoch: string | undefined,
    content: unknown,
    send: (text: string, assertEpoch: (current: string) => void) => Promise<unknown>,
  ) {
    const parts = remotePeerPromptParamsSchema.shape.content.safeParse(content);
    if (!parts.success) invalid();
    const used = new Map<string, Receipt>();
    let images = 0,
      imageBytes = 0;
    const entries: string[] = [];
    const texts: string[] = [];
    for (const part of parts.data) {
      if (part.type === "text") {
        texts.push(part.text);
        continue;
      }
      const receipt = this.receipts.get(part.receiptId);
      if (
        !receipt ||
        receipt.sessionId !== sessionId ||
        receipt.epoch !== epoch ||
        receipt.expiresAt <= Date.now() ||
        receipt.submitting ||
        used.has(part.receiptId)
      )
        invalid();
      used.set(part.receiptId, receipt);
      if (receipt.image) {
        imageBytes += receipt.bytes;
        if (
          ++images > WEB_IMAGE_LIMITS.maxImagesPerMessage ||
          imageBytes > WEB_IMAGE_LIMITS.maxMessageImageBytes
        )
          throw new RpcError("session/attachment-invalid", "Too many or oversized images.");
        entries.push(
          `\n## image-${images}.${receipt.path.split(".").at(-1)}: ${receipt.path}\nImage attachment: true\n`,
        );
      } else entries.push(`\n## ${receipt.name}: ${receipt.path}\n`);
    }
    for (const receipt of used.values()) receipt.submitting = true;
    try {
      // Desktop can reconnect while the caller awaits Thread status or history.
      const result = await send(filePrompt(entries.join(""), texts.join("\n")), (current) => {
        if (current !== epoch) invalid();
      });
      for (const id of used.keys()) this.receipts.delete(id);
      return result;
    } finally {
      for (const receipt of used.values()) receipt.submitting = false;
    }
  }
}
