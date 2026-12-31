/** Bounded reads through the same workspace Remote as the HTML document. */
import type { ClientRemote } from "@deepseek-ai/dsh-api-gateway/client";
import { bytesToBase64 } from "@deepseek-ai/dsh-client-ui-primitives";
import { isAbsoluteWorkspacePath, sessionFileAddress } from "@deepseek-ai/dsh-util-workspace-path";
import type { DocumentFileBytes, SessionFile } from "../rpc.ts";

export interface ImageReader {
  readonly read: ClientRemote["workspaceFiles"]["readBytes"];
  readonly signal: AbortSignal;
  readonly addResource: (address: string, version?: string | null, path?: string) => void;
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function imageType(data: Uint8Array): string | undefined {
  const header = String.fromCharCode(...data.subarray(0, 12));
  if (header.startsWith("\x89PNG\r\n\x1a\n")) {
    return "image/png";
  }
  if (header.startsWith("\xff\xd8\xff")) {
    return "image/jpeg";
  }
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) {
    return "image/gif";
  }
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP") {
    return "image/webp";
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  if (/<!DOCTYPE/iu.test(text)) {
    return undefined;
  }
  const svg = new DOMParser().parseFromString(text, "image/svg+xml");
  if (
    svg.documentElement.localName === "svg" &&
    svg.documentElement.namespaceURI === "http://www.w3.org/2000/svg" &&
    !svg.querySelector("parsererror")
  ) {
    return "image/svg+xml";
  }
  return undefined;
}

/** Count bytes even for invalid or changing files. Never publish a partial image. */
export async function imageUrl(
  file: SessionFile,
  path: string,
  { read, signal, addResource }: ImageReader,
  budget: { remaining: number; chunk: number },
): Promise<string | undefined> {
  const base = isAbsoluteWorkspacePath(path) ? {} : { baseFile: file.path };
  const limit = Math.min(MAX_IMAGE_BYTES, budget.remaining);
  let first: DocumentFileBytes | undefined;
  let offset = 0;
  let data: Uint8Array | undefined;
  while (budget.remaining > 0) {
    signal.throwIfAborted();
    // Probe size cheaply, then verify EOF with one extra byte after the reported end.
    const remaining = first ? (first.bytes ?? limit) - offset : 1;
    const length = Math.min(remaining || 1, budget.chunk, budget.remaining);
    const result = await read(file.sessionId, path, { ...base, range: { offset, length } }, signal);
    signal.throwIfAborted();
    if (!result.ok) {
      const { code, details } = result.error;
      if (code === "workspace-file/too-large" && details.limit > 0 && details.limit < length) {
        budget.chunk = details.limit;
        continue;
      }
      if ("path" in details && typeof details.path === "string") {
        addResource(
          sessionFileAddress(file.sessionId, details.path),
          code === "workspace-file/not-found" ? null : undefined,
        );
      }
      return undefined;
    }
    const part = result.value;
    budget.remaining -= part.data.length;
    if (!first) {
      first = part;
      addResource(sessionFileAddress(file.sessionId, part.absolutePath), part.version, path);
    }
    if (
      part.offset !== offset ||
      part.version !== first.version ||
      part.absolutePath !== first.absolutePath ||
      part.bytes !== first.bytes ||
      (part.bytes ?? 0) > limit ||
      part.data.length > length
    ) {
      return undefined;
    }
    if (part.data.length === 0) {
      if (!data || !part.eof || offset !== (first.bytes ?? offset)) {
        return undefined;
      }
      const image = data.subarray(0, offset);
      const type = imageType(image);
      return type && `data:${type};base64,${bytesToBase64(image)}`;
    }
    data ??= new Uint8Array(first.bytes ?? limit);
    const end = offset + part.data.length;
    if (end > data.length || (part.eof && first.bytes !== undefined && end !== first.bytes)) {
      return undefined;
    }
    data.set(part.data, offset);
    offset = end;
  }
  return undefined;
}
