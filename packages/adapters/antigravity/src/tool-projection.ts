import path from "node:path";

import type {
  HostCommandExecutionItem,
  HostFileChange,
  HostItem,
  HostToolExecutionItem,
} from "@codexhost/harness-adapter";
import type { HostItemId, JsonValue } from "@codexhost/shared-contracts";
import { createTwoFilesPatch, formatPatch, structuredPatch } from "diff";

interface AntigravityToolStep {
  conversation_id?: string;
  step_index?: number;
  step_type?: string;
  tool_name?: string;
  state: string;
  duration_seconds?: number;
  tool_info?: {
    name?: string;
    parameters?: unknown;
    output?: unknown;
    error?: unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function boundedText(value: unknown, limit: number): { text: string; truncated: boolean } | null {
  if (value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return null;
  return { text: text.slice(0, limit), truncated: text.length > limit };
}

export function displayPath(
  nativePath: string,
  cwd: string,
): { path: string; absolute: boolean } | null {
  if (
    typeof nativePath !== "string" ||
    nativePath.trim().length === 0 ||
    nativePath.includes("\0") ||
    nativePath.includes("\n") ||
    nativePath.includes("\r")
  ) {
    return null;
  }
  const resolvedCwd = path.resolve(cwd);
  const resolvedPath = path.isAbsolute(nativePath)
    ? path.resolve(nativePath)
    : path.resolve(cwd, nativePath);
  const relative = path.relative(resolvedCwd, resolvedPath);
  const inside =
    !path.isAbsolute(relative) &&
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`);
  const selected = inside ? relative : resolvedPath;
  const normalized = selected.replaceAll("\\", "/");
  if (normalized.length === 0 || normalized === ".") return null;
  return { path: normalized, absolute: !inside };
}

function unwrapParameters(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (isRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  if (isRecord(value)) return value;
  return null;
}

/** SQLite history stores native edit parameters rather than ACP diff snapshots. */
export function replayedNativeFileChange(
  name: string,
  parameters: unknown,
  cwd: string,
  limit: number,
): HostFileChange | undefined {
  if (name !== "write_file" && name !== "edit_file") return undefined;
  const args = unwrapParameters(parameters);
  if (!args || typeof args.Path !== "string") return undefined;
  const file = displayPath(args.Path, cwd)?.path;
  if (!file) return undefined;

  const kind =
    name === "write_file" && args.Overwrite !== true && args.Append !== true ? "add" : "update";
  let patch: string;
  if (name === "write_file") {
    if (typeof args.Content !== "string") return undefined;
    // For overwrite/append, only the new fragment is available, not the old
    // file or proof of prior existence. Do not infer removals or a new file.
    patch = createTwoFilesPatch(kind === "add" ? "/dev/null" : file, file, "", args.Content);
  } else {
    const edits = Array.isArray(args.Edits) ? args.Edits : [args];
    const hunks: ReturnType<typeof structuredPatch>["hunks"] = [];
    for (const edit of edits) {
      if (
        !isRecord(edit) ||
        typeof edit.Target !== "string" ||
        typeof edit.Replacement !== "string"
      )
        return undefined;
      if (edit.Target === edit.Replacement) continue;
      hunks.push(...structuredPatch(file, file, edit.Target, edit.Replacement).hunks);
    }
    if (!hunks.length) return undefined;
    // The native fragments carry no shared line coordinates. Keep each hunk
    // as a fragment; never concatenate the source text into a fake snapshot.
    patch = formatPatch({
      oldFileName: file,
      newFileName: file,
      oldHeader: "",
      newHeader: "",
      hunks,
    });
  }
  return {
    path: file,
    kind,
    diffScope: "fragment",
    unifiedDiff: patch.length > limit ? `${patch.slice(0, limit)}\n[diff truncated]\n` : patch,
  };
}

/** Each update_steps replaces the whole checklist. Never publish a partial replacement. */
export function antigravityStepTodos(parameters: unknown): JsonValue | undefined {
  const steps = unwrapParameters(parameters)?.steps;
  if (!Array.isArray(steps)) return undefined;
  const todos: JsonValue[] = [];
  for (const step of steps) {
    if (!isRecord(step) || typeof step.title !== "string" || !step.title.trim()) return undefined;
    const content = step.title.trim();
    switch (step.status) {
      case "pending":
      case "in_progress":
        todos.push({ content, status: step.status });
        break;
      case "done":
        todos.push({ content, status: "completed" });
        break;
      case "skipped":
      case "failed":
        // Codex has no such states. Preserve the reason without counting a success.
        todos.push({ content: `[${step.status}] ${content}`, status: "pending" });
        break;
      default:
        return undefined;
    }
  }
  return { todos };
}

export function unwrapJsonString(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  const trimmed = value.trim();
  if (
    trimmed !== value &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return value;
}

function extractString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string") return unwrapJsonString(val);
  }
  for (const wrapper of ["input", "arguments", "params", "parameters"] as const) {
    if (isRecord(record[wrapper])) {
      const nested = extractString(record[wrapper] as Record<string, unknown>, keys);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

export function compactToolName(toolName: string): string {
  const baseName = toolName.includes(":")
    ? toolName.slice(toolName.lastIndexOf(":") + 1)
    : toolName.includes(".")
      ? toolName.slice(toolName.lastIndexOf(".") + 1)
      : toolName;
  return baseName.toLowerCase().replaceAll(/[_-]/g, "");
}

const COMPACT_WRITE_TOOLS = new Set(["writetofile", "writefile", "write"]);
const COMPACT_REPLACE_TOOLS = new Set([
  "replacefilecontent",
  "multireplacefilecontent",
  "replacecontent",
  "replace",
  "editfile",
  "edit",
  "sedfile",
  "notebookedit",
]);
const COMPACT_COMMAND_TOOLS = new Set([
  "runcommand",
  "bash",
  "exec",
  "terminal",
  "run",
  "shell",
  "powershell",
  "command",
]);

export function isAntigravityFileMutatingTool(toolName: string): boolean {
  const compact = compactToolName(toolName);
  return COMPACT_WRITE_TOOLS.has(compact) || COMPACT_REPLACE_TOOLS.has(compact);
}

/** The target path declared by a file-mutating tool's native arguments. */
export function toolTargetFile(toolName: string, params: unknown): string | null {
  if (!isAntigravityFileMutatingTool(toolName)) return null;
  const record = unwrapParameters(params);
  if (!record) return null;
  const rawPath = extractString(record, [
    "TargetFile",
    "targetFile",
    "target_file",
    "AbsolutePath",
    "absolutePath",
    "absolute_path",
    "filePath",
    "file_path",
    "path",
    "file",
  ]);
  return rawPath && rawPath.trim().length > 0 ? rawPath : null;
}

export function synthesizeAntigravityCommand(
  toolName: string,
  params: unknown,
  cwd?: string,
): { command: string; cwd?: string } | null {
  const record = unwrapParameters(params);
  if (!record) return null;
  const compact = compactToolName(toolName);

  if (COMPACT_COMMAND_TOOLS.has(compact)) {
    const commandLine = extractString(record, [
      "CommandLine",
      "commandLine",
      "command_line",
      "command",
      "cmd",
      "script",
    ]);
    if (!commandLine || commandLine.trim().length === 0) return null;
    const workingDir = extractString(record, [
      "Cwd",
      "cwd",
      "workingDirectory",
      "working_directory",
    ]);
    let resolvedCwd: string | undefined;
    if (workingDir && workingDir.trim().length > 0) {
      resolvedCwd =
        cwd && !path.isAbsolute(workingDir) ? path.resolve(cwd, workingDir) : workingDir;
    } else if (cwd) {
      resolvedCwd = cwd;
    }
    return { command: commandLine, ...(resolvedCwd ? { cwd: resolvedCwd } : {}) };
  }

  return null;
}

export function startAntigravityToolItem(
  newItemId: HostItemId,
  step: AntigravityToolStep,
  cwd?: string,
): HostItem {
  const toolName = step.tool_name ?? step.tool_info?.name ?? "antigravity.tool";
  const parameters = step.tool_info?.parameters;

  const command = synthesizeAntigravityCommand(toolName, parameters, cwd);
  if (command) {
    const item: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: newItemId,
      command: command.command,
      ...(command.cwd ? { cwd: command.cwd } : cwd ? { cwd } : {}),
    };
    return item;
  }

  const item: HostToolExecutionItem = {
    type: "toolExecution",
    itemId: newItemId,
    toolName,
    arguments: jsonValue(parameters),
  };
  return item;
}

export function completeAntigravityToolItem(
  item: HostItem,
  step: AntigravityToolStep,
  toolOutputLimit: number,
  cwd?: string,
): HostItem {
  const output = boundedText(step.tool_info?.output ?? step.tool_info?.error, toolOutputLimit);
  const durationMs =
    typeof step.duration_seconds === "number"
      ? Math.max(0, Math.round(step.duration_seconds * 1_000))
      : undefined;

  if (item.type === "commandExecution") {
    const completed: HostCommandExecutionItem = {
      ...item,
      ...(item.cwd ? { cwd: item.cwd } : cwd ? { cwd } : {}),
      ...(output
        ? {
            output: output.text,
            ...(output.truncated ? { outputTruncated: true } : {}),
          }
        : {}),
      exitCode: step.state === "ERROR" ? 1 : 0,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
    return completed;
  }

  // A File Change Item already carries the applied patch the Language Server
  // recorded, so completion has nothing to add to it.
  if (item.type === "fileChange") return item;

  if (item.type === "toolExecution") {
    const parameters = step.tool_info?.parameters;
    const completed: HostToolExecutionItem = {
      ...item,
      ...(parameters !== undefined ? { arguments: jsonValue(parameters) } : {}),
      ...(output
        ? {
            output: {
              content: [{ type: "text", text: output.text }],
              ...(output.truncated ? { truncated: true } : {}),
            },
          }
        : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
    return completed;
  }

  return item;
}
