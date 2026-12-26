import type { HostItem } from "./projector.ts";
import type { ChItem } from "./ch-thread-view.ts";

/** Project only complete, supported Codex actions. Never summarize part of a pipeline. */
function commandActions(item: Record<string, unknown>) {
  const raw = [item.commandActions, item.parsed_cmd, item.parsedCmd].find(
    (value): value is unknown[] => Array.isArray(value) && value.length > 0,
  );
  if (!raw || raw.length > 8) return;
  const actions: { kind: "read" | "search" | "directory"; target: string }[] = [];
  for (const action of raw) {
    if (!action || typeof action !== "object" || !("type" in action)) return;
    const { type } = action;
    const kind = type === "listFiles" || type === "list_files" ? "directory" : type;
    if (kind !== "read" && kind !== "search" && kind !== "directory") return;
    const path = "path" in action ? action.path : undefined;
    const target =
      kind === "search"
        ? "query" in action
          ? action.query
          : undefined
        : kind === "read" && "name" in action
          ? action.name
          : path;
    if (typeof target !== "string" || !target.trim() || target.length > 512) return;
    actions.push({ kind, target });
  }
  return actions;
}

export function commandItem(item: ChItem): HostItem {
  const actions = commandActions(item);
  return {
    type: "commandExecution",
    itemId: item.id,
    command: String(item.command ?? ""),
    ...(actions ? { commandActions: actions } : {}),
    cwd: String(item.cwd ?? ""),
    output: String(item.aggregatedOutput ?? ""),
    exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
  };
}
