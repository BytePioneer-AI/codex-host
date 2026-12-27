import type { HostAgentMessageItem } from "@codexhost/harness-adapter";
import { LocalMediaMarkdownStream } from "@codexhost/harness-adapter/local-media-markdown";

/** Creates a fresh display projection plus the prefix it can publish immediately. */
export function createAgentMediaStream(
  text: string,
  cwd: string,
): { media: LocalMediaMarkdownStream; delta: string } {
  const media = new LocalMediaMarkdownStream([cwd], undefined, { relativeImagesOnly: true });
  return { media, delta: media.append(text) };
}

/** Display-only state; the projector keeps native text separately for completion validation. */
export function createAgentMedia(text: string, cwd: string): LocalMediaMarkdownStream {
  return createAgentMediaStream(text, cwd).media;
}

/** History uses the same rules and per-Item existence cache as live projection. */
export function projectAgentMessageMedia(
  item: HostAgentMessageItem,
  cwd: string,
): HostAgentMessageItem {
  const media = createAgentMedia(item.text, cwd);
  media.flush();
  return { ...item, text: media.text };
}
