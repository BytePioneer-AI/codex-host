/**
 * Worker thread entrypoint for owning-host image thumbnail decoding, EXIF orientation,
 * Lanczos-2 resizing, and encoding. Bundled alongside `server.mjs` as
 * `image-thumbnail-worker.mjs` for release and standalone distributions.
 */
import { parentPort } from "node:worker_threads";
import {
  transformImageThumbnail,
  type ThumbnailTransformInput,
  type ThumbnailTransformOutput,
} from "./image-preview-codec.ts";

export interface ThumbnailWorkerRequest extends ThumbnailTransformInput {
  readonly id: number;
}

export type ThumbnailWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly result: ThumbnailTransformOutput }
  | { readonly id: number; readonly ok: false; readonly message: string };

if (parentPort) {
  const port = parentPort;
  port.on("message", (message: ThumbnailWorkerRequest) => {
    try {
      const result = transformImageThumbnail(message);
      if (result.kind === "thumbnail") {
        // Detach into an exact-sized standalone ArrayBuffer so postMessage transfers zero-copy
        // without risking Node's shared Buffer pool.
        const copy = new Uint8Array(result.bytes.byteLength);
        copy.set(result.bytes);
        const response: ThumbnailWorkerResponse = {
          id: message.id,
          ok: true,
          result: { ...result, bytes: copy },
        };
        port.postMessage(response, [copy.buffer]);
      } else {
        const response: ThumbnailWorkerResponse = { id: message.id, ok: true, result };
        port.postMessage(response);
      }
    } catch (error) {
      const response: ThumbnailWorkerResponse = {
        id: message.id,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
      port.postMessage(response);
    }
  });
}
