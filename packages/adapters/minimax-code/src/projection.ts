import type { HostFileChange, HostItem, HostToolOutput } from "@codexhost/harness-adapter";
import { hostItemIdSchema, jsonValueSchema } from "@codexhost/shared-contracts";
import { createTwoFilesPatch } from "diff";
import { nativeId, record } from "./native.js";

export function itemId(kind: string, id: string) {
  return hostItemIdSchema.parse(`${kind}:${id}`);
}

// Content blocks: ACP's ContentBlock schema defines image/audio/resource
// variants alongside text, but no MiniMax Code native sample emitting a
// non-text block has been observed, and the persisted journal only carries
// text. The host contract can render image blocks, but projecting unverified
// wire shapes here would be speculative; revisit once a real native sample
// exists (audit F-08).
function output(value: unknown): HostToolOutput | undefined {
  if (!Array.isArray(value)) return;
  const content: HostToolOutput["content"] = [];
  for (const entry of value) {
    const block = record(entry);
    const data = block?.type === "content" ? record(block.content) : block;
    if (data?.type === "text" && typeof data.text === "string")
      content.push({ type: "text", text: data.text });
  }
  if (content.length) return { content };
}

function fileChanges(content: unknown): HostFileChange[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((value): HostFileChange[] => {
    const block = record(value);
    if (
      block?.type !== "diff" ||
      !nativeId(block.path) ||
      typeof block.newText !== "string" ||
      !(block.oldText == null || typeof block.oldText === "string")
    )
      return [];
    const oldText = block.oldText ?? "";
    if (oldText === block.newText) return [];
    return [
      {
        path: block.path,
        kind: block.oldText == null ? "add" : "update",
        unifiedDiff: createTwoFilesPatch(
          block.oldText == null ? "/dev/null" : block.path,
          block.path,
          oldText,
          block.newText,
        ),
        ...(block.oldText == null ? {} : { diffScope: "fragment" }),
      },
    ];
  });
}

export function fileChangeItem(id: string, changes: HostFileChange[]): HostItem {
  return {
    type: "fileChange",
    itemId: itemId("diff", id),
    changes,
    sourceItemIds: [itemId("tool", id)],
  };
}

export function toolItems(id: string, update: Record<string, unknown>, cwd: string): HostItem[] {
  const input = record(update.rawInput);
  const raw = record(update.rawOutput);
  const details = record(raw?.details);
  const processOutput = record(details?.processOutput);
  const toolOutput = output(update.content) ?? output(raw?.content);
  const items: HostItem[] = [];
  if (update.kind === "execute" && typeof input?.command === "string") {
    const streams = [processOutput?.stdout, processOutput?.stderr].filter(
      (value): value is string => typeof value === "string" && value !== "",
    );
    const text = streams.length
      ? streams.join("\n")
      : toolOutput?.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    items.push({
      type: "commandExecution",
      itemId: itemId("tool", id),
      command: input.command,
      cwd: typeof input.cwd === "string" ? input.cwd : cwd,
      ...(text === undefined ? {} : { output: text }),
      ...(processOutput?.stdoutTruncated === true || processOutput?.stderrTruncated === true
        ? { outputTruncated: true }
        : {}),
      ...(processOutput?.exitCode === null || typeof processOutput?.exitCode === "number"
        ? { exitCode: processOutput.exitCode }
        : {}),
    });
  } else {
    items.push({
      type: "toolExecution",
      itemId: itemId("tool", id),
      toolName: nativeId(update.name)
        ? update.name
        : nativeId(update.title)
          ? update.title
          : "MiniMax Code tool",
      arguments: jsonValueSchema.safeParse(update.rawInput).data ?? null,
      ...(toolOutput ? { output: toolOutput } : {}),
    });
  }
  const changes = fileChanges(update.content);
  if (changes.length && update.status === "completed") items.push(fileChangeItem(id, changes));
  return items;
}
