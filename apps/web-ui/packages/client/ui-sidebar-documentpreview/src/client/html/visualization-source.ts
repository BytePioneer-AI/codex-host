/** Small, versioned reads through the owning Session's existing workspace permissions. */
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-api-workspace-files/remote";

const LIMIT = 1_000_000;
const CHUNK = 256 * 1024;

export type VisualizationSource = Uint8Array<ArrayBuffer> | "unavailable" | "changed" | "tooLarge";

/** Read a complete file in bounded windows. Never combine different versions or targets. */
export async function readVisualization(
  files: Pick<Context["remote"]["workspaceFiles"], "stat" | "readBytes">,
  sessionId: SessionId,
  path: string,
  signal: AbortSignal,
): Promise<VisualizationSource> {
  signal.throwIfAborted();
  const meta = await files.stat(sessionId, path, signal);
  signal.throwIfAborted();
  if (!meta.ok) return "unavailable";
  const { absolutePath, version, bytes } = meta.value;
  if (bytes !== undefined && bytes > LIMIT) return "tooLarge";
  if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes <= 0)) return "unavailable";
  if (!version || !/\.html?$/iu.test(absolutePath)) return "unavailable";
  const buffer = new Uint8Array(bytes ?? LIMIT);
  let offset = 0;
  while (offset < buffer.length) {
    const length = Math.min(CHUNK, buffer.length - offset);
    const page = await files.readBytes(sessionId, path, { range: { offset, length } }, signal);
    signal.throwIfAborted();
    if (!page.ok)
      return page.error.code === "workspace-file/too-large" ? "tooLarge" : "unavailable";
    const next = page.value;
    if (
      next.version !== version ||
      next.absolutePath !== absolutePath ||
      next.offset !== offset ||
      (bytes !== undefined && next.bytes !== undefined && next.bytes !== bytes)
    )
      return "changed";
    if (next.bytes !== undefined && next.bytes > LIMIT) return "tooLarge";
    if (next.data.length > length || (!next.eof && next.data.length !== length)) return "changed";
    buffer.set(next.data, offset);
    offset += next.data.length;
    if (next.eof) {
      if (offset === 0) return "unavailable";
      if (
        (bytes !== undefined && offset !== bytes) ||
        (next.bytes !== undefined && offset !== next.bytes)
      )
        return "changed";
      // A page can report metadata captured before its bytes were read.
      const final = await files.stat(sessionId, path, signal);
      signal.throwIfAborted();
      if (!final.ok) return "unavailable";
      if (
        final.value.absolutePath !== absolutePath ||
        final.value.version !== version ||
        (final.value.bytes !== undefined && final.value.bytes !== offset)
      )
        return "changed";
      return offset === buffer.length ? buffer : buffer.slice(0, offset);
    }
  }
  return bytes === undefined ? "tooLarge" : "changed";
}
