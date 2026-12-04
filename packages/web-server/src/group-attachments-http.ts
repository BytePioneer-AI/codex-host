/** Group Chat attachment upload and image preview HTTP endpoints, reusing WebFiles and WebImages. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { groupRoomIdSchema, type GroupAttachment } from "@codexhost/shared-contracts";
import type { WebFiles } from "./web-files.ts";
import type { WebImages } from "./web-images.ts";
import { RpcError } from "./transport.ts";

export const GROUP_ATTACHMENT_UPLOAD_PATH = "/api/codexhost/groups/upload";
export const GROUP_ATTACHMENT_IMAGE_PATH = "/api/codexhost/groups/image";

export async function serveGroupAttachmentUpload(
  files: WebFiles,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const send = (status: number, body: unknown) =>
    response
      .writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(JSON.stringify(body));

  try {
    if (
      request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/octet-stream"
    ) {
      send(415, { ok: false, error: { message: "content type must be application/octet-stream" } });
      return;
    }
    const url = new URL(request.url ?? "", "http://localhost");
    const parsedRoomId = groupRoomIdSchema.safeParse(url.searchParams.get("roomId"));
    if (!parsedRoomId.success) {
      send(400, { ok: false, error: { message: "valid roomId is required" } });
      return;
    }
    const name = url.searchParams.get("name") ?? undefined;
    const rawMediaType = url.searchParams.get("imageMediaType")?.trim();
    const imageMediaType = rawMediaType && rawMediaType.length > 0 ? rawMediaType : undefined;
    const scopeId = `group:${parsedRoomId.data}`;
    const chunks = async function* () {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        yield chunk as Buffer;
      }
    };
    const { receiptId } = await files.upload(scopeId, chunks(), name, imageMediaType);
    const [saved] = await files.resolve(scopeId, [receiptId]);
    if (!saved) {
      send(500, { ok: false, error: { message: "Stored attachment unavailable" } });
      return;
    }
    const value: GroupAttachment = saved.image
      ? {
          kind: "image",
          attachmentId: saved.image.attachmentId,
          name: saved.file.name,
          path: saved.path,
          bytes: saved.image.bytes,
          mediaType: saved.image.mediaType,
          width: saved.image.width,
          height: saved.image.height,
        }
      : {
          kind: "file",
          attachmentId: saved.file.attachmentId,
          name: saved.file.name,
          path: saved.path,
          bytes: saved.file.bytes,
        };
    send(200, { ok: true, value });
  } catch (error) {
    send(200, {
      ok: false,
      error: {
        code: error instanceof RpcError ? error.code : "gateway/internal",
        message: error instanceof Error ? error.message : "Attachment upload failed",
      },
    });
  } finally {
    request.resume();
  }
}

export function serveGroupAttachmentImage(
  images: WebImages,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const url = new URL(request.url ?? "", "http://localhost");
  const id = url.searchParams.get("id") ?? "";
  if (!id.startsWith("web-image:")) {
    response.writeHead(400, { "cache-control": "no-store" }).end();
    return;
  }
  try {
    const image = images.readBytes(id);
    response
      .writeHead(200, {
        "content-type": image.ref.mediaType,
        "content-length": String(image.bytes.byteLength),
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      })
      .end(image.bytes);
  } catch {
    response.writeHead(404, { "cache-control": "no-store" }).end();
  }
}
