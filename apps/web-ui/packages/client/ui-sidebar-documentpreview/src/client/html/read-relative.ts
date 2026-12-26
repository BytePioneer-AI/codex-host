/** Adapt a relative workspace read without changing its Session or Host path authority. */
import type { RemoteResult } from "@deepseek-ai/dsh-api-remotes/client";
import type { DocumentFileBytes } from "../rpc.ts";
import type { ReadHtmlRelative } from "./pack.ts";
import { sessionFileAddress } from "@deepseek-ai/dsh-util-workspace-path";
import { hostFileOf } from "../rpc.ts";

const MAX_CHUNK_BYTES = 2 * 1024 * 1024;

/**
 * Read one dependency relative to the addressed HTML file through the Host.
 * @param address - root HTML file address.
 * @param relativePath - decoded dependency path, resolved only by the Host.
 * @param signal - cancellation shared by the tab and packing operation.
 * @returns the complete-byte result, including declared failures.
 */
export type ReadHtmlRelated = (
  address: string,
  relativePath: string,
  signal: AbortSignal,
  absolute?: boolean,
  range?: { readonly offset: number; readonly length: number },
) => Promise<RemoteResult<DocumentFileBytes>>;

/**
 * Bind a package reader to the original HTML file's address.
 * @param readRelated - workspace reader using the Session in the root HTML address.
 * @param address - root HTML file address.
 * @param lifetime - tab lifetime.
 * @param addResource - subscribes to the dependency path reported by the Host.
 * @returns a reader that strips URL query/fragment, decodes one path, and preserves Host failures.
 */
export function createReadHtmlRelative(
  readRelated: ReadHtmlRelated,
  address: string,
  lifetime: AbortSignal,
  addResource: (address: string) => void,
): ReadHtmlRelative {
  let chunkLimit = MAX_CHUNK_BYTES;
  return async (reference, signal, image, maxBytes, onBytes) => {
    const suffix = reference.search(/[?#]/u);
    const rawPath = suffix === -1 ? reference : reference.slice(0, suffix);
    const path = decodeURIComponent(image ? rawPath.replaceAll("\\", "/") : rawPath);
    const absolute = image === true && /^(?:\/[^/]|[a-z]:[/\\])/iu.test(path);
    if (
      path.length === 0 ||
      (!absolute && /^(?:[a-z][a-z\d+.-]*:|[/\\])/iu.test(path)) ||
      path.includes("\0") ||
      (!absolute && path.includes("\\"))
    ) {
      throw new Error("HTML dependency must use a relative file path");
    }
    const combined = AbortSignal.any([lifetime, signal]);
    combined.throwIfAborted();
    const file = hostFileOf(address);
    const tracked = new Set<string>();
    const track = (path: string): void => {
      if (!tracked.has(path)) {
        tracked.add(path);
        addResource(sessionFileAddress(file.sessionId, path));
      }
    };
    const read = async (range?: { offset: number; length: number }): Promise<DocumentFileBytes> => {
      const result = await readRelated(address, path, combined, absolute, range);
      combined.throwIfAborted();
      if (!result.ok) {
        const limit =
          result.error.code === "workspace-file/too-large" &&
          "limit" in result.error.details &&
          typeof result.error.details.limit === "number"
            ? result.error.details.limit
            : undefined;
        if (
          !(range !== undefined && limit !== undefined) &&
          "path" in result.error.details &&
          typeof result.error.details.path === "string"
        ) {
          track(result.error.details.path);
        }
        const error = new Error(result.error.message) as Error & { limit?: number };
        if (limit !== undefined) {
          error.limit = limit;
        }
        throw error;
      }
      track(result.value.absolutePath);
      if (image && maxBytes !== undefined) {
        onBytes?.(result.value.data.byteLength);
      }
      return result.value;
    };
    if (!image || maxBytes === undefined) {
      return read();
    }

    const first = await read({ offset: 0, length: 1 });
    if (first.offset !== 0 || first.data.length > 1 || (first.bytes ?? 0) > maxBytes) {
      throw new Error("HTML image exceeds its byte limit");
    }
    const chunks = [first.data];
    let length = first.data.length;
    let current = first;
    const readChunk = async (offset: number, desired: number): Promise<DocumentFileBytes> => {
      let requested = Math.min(desired, chunkLimit);
      for (;;) {
        try {
          return await read({ offset, length: requested });
        } catch (error: unknown) {
          const limit = rangeLimitOf(error);
          if (limit !== undefined && limit >= 1 && limit < requested) {
            chunkLimit = Math.min(chunkLimit, limit);
            requested = chunkLimit;
            continue;
          }
          throw error;
        }
      }
    };
    const verify = (next: DocumentFileBytes, offset: number): void => {
      if (
        next.offset !== offset ||
        next.version !== first.version ||
        next.absolutePath !== first.absolutePath ||
        next.bytes !== first.bytes
      ) {
        throw new Error("HTML image changed during reading");
      }
    };
    while (!current.eof) {
      const remaining = first.bytes === undefined ? maxBytes - length + 1 : first.bytes - length;
      const count = Math.min(MAX_CHUNK_BYTES, maxBytes - length + 1, remaining);
      if (count < 1) {
        throw new Error(
          first.bytes === undefined
            ? "HTML image exceeds its byte limit"
            : "HTML image read is incomplete",
        );
      }
      const next = await readChunk(length, count);
      verify(next, length);
      if (next.data.length === 0 || next.data.length > count) {
        throw new Error("HTML image read is incomplete");
      }
      length += next.data.length;
      if (length > maxBytes) {
        throw new Error("HTML image exceeds its byte limit");
      }
      chunks.push(next.data);
      current = next;
    }
    if (first.bytes !== undefined && first.bytes !== length) {
      throw new Error("HTML image read is incomplete");
    }
    const end = await read({ offset: length, length: 1 });
    verify(end, length);
    if (end.data.length !== 0 || !end.eof) {
      throw new Error("HTML image changed during reading");
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    return { ...first, data, eof: true };
  };
}

function rangeLimitOf(error: unknown): number | undefined {
  if (!(error instanceof Error) || !("limit" in error)) {
    return undefined;
  }
  const limit = (error as Error & { readonly limit?: unknown }).limit;
  return typeof limit === "number" ? limit : undefined;
}
