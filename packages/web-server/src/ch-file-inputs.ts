/** File upload/admission facade. Native Threads remain owned by the existing CH Host. */
import { WEB_IMAGE_LIMITS, type WebImages } from "./web-images.ts";
import type { WebFiles, SavedFile, StagedWebAttachment } from "./web-files.ts";
import { filePrompt, nativeUserInput, type EditableQueuedAttachment } from "./native-user-input.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

export interface FileUploadTiming {
  ownerBeforeMs?: number;
  receiveStoreMs?: number;
  ownerAfterMs?: number;
}

export class ChFileInputs {
  constructor(
    private readonly files: WebFiles,
    private readonly images: WebImages,
    private readonly owner: (id: string) => Promise<string>,
  ) {}
  async upload(
    id: string,
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
    imageMediaType?: string,
    timing?: FileUploadTiming,
  ) {
    const measure = async <T>(
      stage: keyof FileUploadTiming,
      work: () => Promise<T>,
    ): Promise<T> => {
      const started = performance.now();
      try {
        return await work();
      } finally {
        if (timing) timing[stage] = performance.now() - started;
      }
    };
    const before = await measure("ownerBeforeMs", () => this.owner(id));
    const value = await measure("receiveStoreMs", () =>
      this.files.upload(before, chunks, name, imageMediaType),
    );
    const after = await measure("ownerAfterMs", () => this.owner(id));
    if (before !== after) this.files.bind(before, after);
    return value;
  }
  register(rpc: RpcRegistry): void {
    rpc.register("fileUploads/upload", async (args) => {
      const request = args.request as { data?: unknown; name?: unknown } | undefined;
      if (
        typeof args.agentId !== "string" ||
        typeof request?.data !== "string" ||
        (request.name !== undefined && typeof request.name !== "string")
      )
        throw new RpcError("session/attachment-invalid", "Invalid file upload.", {
          reason: "FILE_NOT_STAGED",
        });
      const bytes = Buffer.from(request.data, "base64");
      if (bytes.toString("base64") !== request.data)
        throw new RpcError("session/attachment-invalid", "File must use canonical base64.", {
          reason: "FILE_NOT_STAGED",
        });
      return this.upload(
        args.agentId,
        (async function* () {
          yield bytes;
        })(),
        request.name as string | undefined,
      );
    });
  }
  private ids(content: unknown): string[] {
    if (!Array.isArray(content))
      throw new RpcError("session/attachment-invalid", "Invalid prompt content.");
    const ids: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object" || !["text", "image", "file"].includes(part.type))
        throw new RpcError("session/attachment-invalid", "Unsupported prompt content.");
      if (part.type === "file") {
        if (typeof part.receiptId !== "string")
          throw new RpcError("session/attachment-invalid", "File must cite its upload receipt.", {
            reason: "FILE_NOT_STAGED",
          });
        ids.push(part.receiptId);
      }
    }
    return ids;
  }
  async prepare(
    id: string,
    content: unknown,
  ): Promise<{
    input: Array<{ type: "text"; text: string }>;
    presentation: unknown[];
    receiptImages: Array<{ type: "localImage"; path: string }>;
  }> {
    const ids = this.ids(content);
    // Resolve/validate all receipts before saving images or allocating a native Thread.
    const files = await this.files.resolve(id, ids);
    const parts = content as Array<{ type: string; text?: string }>;
    const input = this.images.prepare(
      parts.filter((part) => part.type !== "file"),
      files.flatMap((file) => (file.image ? [file.image] : [])),
    );
    let presentationIndex = 0;
    const presentation = this.images.presentation(parts).map((part) => {
      if ((part as { type: string }).type !== "file") return part;
      const file = files[presentationIndex++] as SavedFile;
      return file.image ? { type: "localImage", path: file.path } : part;
    });
    const receiptImages: Array<{ type: "localImage"; path: string }> = [];
    if (!files.length) return { input, presentation, receiptImages };
    const projected = nativeUserInput(input);
    const images = projected.filter((part) => part.type === "nativeImage");
    // Display parsing must never rewrite the user's execution body, including
    // a literal example that itself looks like serialized native attachment context.
    const request = parts
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n");
    let fileIndex = 0,
      encodedImageIndex = 0,
      imageIndex = 0;
    const entries = parts
      .flatMap((part) => {
        if (part.type === "file") {
          const file = files[fileIndex++] as SavedFile;
          if (file.image) {
            receiptImages.push({ type: "localImage", path: file.path });
            const name = `image-${++imageIndex}.${file.path.split(".").at(-1)}`;
            return [`\n## ${name}: ${file.path}\nImage attachment: true\n`];
          }
          return [`\n## ${file.file.name}: ${file.path}\n`];
        }
        if (part.type === "image") {
          const image = images[encodedImageIndex++];
          const name = `image-${++imageIndex}.${image?.name?.split(".").at(-1)}`;
          return image && "path" in image.source
            ? [`\n## ${name}: ${image.source.path}\nImage attachment: true\n`]
            : [];
        }
        return [];
      })
      .join("");
    return {
      input: [
        {
          type: "text" as const,
          text: filePrompt(entries, request),
        },
      ],
      presentation,
      receiptImages,
    };
  }
  accepted(id: string, content: unknown): void {
    this.files.consume(id, this.ids(content));
  }
  /**
   * Re-stage already-stored Web attachments for an authorized Thread without additional Host RPCs.
   * Rolls back all issued receipts if any attachment fails validation or exceeds image limits.
   */
  async stageStored(
    sessionId: string,
    attachments: readonly EditableQueuedAttachment[],
  ): Promise<StagedWebAttachment[]> {
    const staged: StagedWebAttachment[] = [];
    let imageCount = 0;
    let imageBytes = 0;
    try {
      for (const attachment of attachments) {
        const entry = await this.files.stage(
          sessionId,
          attachment.path,
          attachment.kind === "image" ? attachment.name : undefined,
        );
        staged.push(entry);
        if (entry.kind !== attachment.kind)
          throw new RpcError(
            "session/attachment-invalid",
            "Queued attachment kind did not match stored Web object.",
            { reason: "FILE_UNAVAILABLE" },
          );
        if (entry.kind === "image") {
          imageCount += 1;
          if (imageCount > WEB_IMAGE_LIMITS.maxImagesPerMessage)
            throw new RpcError("session/attachment-invalid", "At most 20 images can be attached.", {
              reason: "TOO_MANY_IMAGES",
            });
          imageBytes += entry.image?.bytes ?? entry.file.bytes;
          if (imageBytes > WEB_IMAGE_LIMITS.maxMessageImageBytes)
            throw new RpcError(
              "session/attachment-invalid",
              "Images exceed 50 MiB in one message.",
              { reason: "IMAGES_TOO_LARGE" },
            );
        }
      }
      return staged;
    } catch (error) {
      this.discard(
        sessionId,
        staged.map((entry) => entry.receiptId),
      );
      throw error;
    }
  }
  discard(sessionId: string, receiptIds: readonly string[]): void {
    if (receiptIds.length > 0) this.files.consume(sessionId, receiptIds);
  }
}
