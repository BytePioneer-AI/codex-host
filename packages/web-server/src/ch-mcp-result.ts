import type { ChItem } from "./ch-thread-view.ts";
import { isRecord } from "./collab-tool-normalize.ts";

/** Keep the surface hint without exposing raw browser metadata to the timeline. */
export function hasBrowserSurface(item: ChItem): boolean {
  if (item.server !== "cua_repl" || item.tool !== "js" || !isRecord(item.result)) return false;
  const meta = item.result._meta ?? item.result.meta;
  if (!isRecord(meta)) return false;
  const surface = meta["codex/toolSurface"];
  return (
    (isRecord(surface) && surface.kind === "browserUse") ||
    meta["codex/browserUse"] === true ||
    isRecord(meta.browser_use)
  );
}

/** The text an MCP result or error carries; non-text blocks keep their JSON form. */
export function mcpResultText(item: ChItem): string {
  if (isRecord(item.error) && typeof item.error.message === "string") return item.error.message;
  if (!isRecord(item.result) || !Array.isArray(item.result.content)) return "";
  return item.result.content
    .map((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? block.text
        : JSON.stringify(block),
    )
    .join("\n");
}
