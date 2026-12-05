import type { ToolCallContent } from "@agentclientprotocol/sdk";
import type { HostFileChange } from "@codexhost/harness-adapter";
import { createTwoFilesPatch } from "diff";

export function acpFileChanges(
  content: readonly ToolCallContent[],
  maxDiffLength = 100_000,
): HostFileChange[] {
  const changes: HostFileChange[] = [];
  let remaining = maxDiffLength;
  for (const entry of content) {
    if (remaining <= 0) break;
    if (entry.type !== "diff" || entry.oldText === entry.newText) continue;
    const kind = entry.oldText == null ? "add" : "update";
    const unifiedDiff = createTwoFilesPatch(
      kind === "add" ? "/dev/null" : entry.path,
      entry.path,
      entry.oldText ?? "",
      entry.newText,
      undefined,
      undefined,
      { timeout: 100 },
    );
    if (unifiedDiff === undefined || unifiedDiff.length > remaining) continue;
    changes.push({ path: entry.path, kind, unifiedDiff });
    remaining -= unifiedDiff.length;
  }
  return changes;
}
