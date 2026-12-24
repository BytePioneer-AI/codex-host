import type { CanUseTool, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeApprovalRequest, ClaudeApprovalSuggestionScope } from "./transport.js";

const APPROVAL_TITLE_MAX_LENGTH = 120;
const APPROVAL_DESCRIPTION_MAX_LENGTH = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidApprovalToolName(toolName: string): boolean {
  return boundedDisplayText(toolName, APPROVAL_TITLE_MAX_LENGTH) !== null;
}

function boundedDisplayText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= maxLength ? text : null;
}

const SESSION_PERMISSION_DESTINATIONS = new Set(["session", "cliArg"]);
const PERSISTENT_PERMISSION_DESTINATIONS = new Set([
  "userSettings",
  "projectSettings",
  "localSettings",
]);
const PERMISSION_BEHAVIORS = new Set(["allow", "deny", "ask"]);
const PERMISSION_MODES = new Set([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
]);

function permissionUpdateDestination(value: unknown): "session" | "always" | undefined {
  if (typeof value !== "string") return undefined;
  if (SESSION_PERMISSION_DESTINATIONS.has(value)) return "session";
  if (PERSISTENT_PERMISSION_DESTINATIONS.has(value)) return "always";
  return undefined;
}

function isPermissionUpdate(value: unknown): value is PermissionUpdate {
  if (!isRecord(value) || !permissionUpdateDestination(value.destination)) return false;
  if (value.type === "setMode") {
    return typeof value.mode === "string" && PERMISSION_MODES.has(value.mode);
  }
  if (value.type === "addDirectories" || value.type === "removeDirectories") {
    return (
      Array.isArray(value.directories) &&
      value.directories.every((directory) => typeof directory === "string")
    );
  }
  if (value.type === "addRules" || value.type === "replaceRules" || value.type === "removeRules") {
    return (
      typeof value.behavior === "string" &&
      PERMISSION_BEHAVIORS.has(value.behavior) &&
      Array.isArray(value.rules) &&
      value.rules.every(
        (rule) =>
          isRecord(rule) &&
          typeof rule.toolName === "string" &&
          (rule.ruleContent === undefined || typeof rule.ruleContent === "string"),
      )
    );
  }
  return false;
}

function permissionSuggestionScope(value: unknown): ClaudeApprovalSuggestionScope | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isPermissionUpdate)) {
    return undefined;
  }
  return value.some(({ destination }) => permissionUpdateDestination(destination) === "always")
    ? "always"
    : "session";
}

export function parseApprovalRequest(
  requestId: string,
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
  agentLabel?: string,
): ClaudeApprovalRequest | null {
  const toolTitle = [options.title, options.displayName, options.description, toolName]
    .map((value) => boundedDisplayText(value, APPROVAL_TITLE_MAX_LENGTH))
    .find((value): value is string => value !== null);
  if (!toolTitle) return null;
  // Name the Workflow agent asking, since several agents may ask for the same tool at once.
  const title = agentLabel
    ? `${agentLabel}: ${toolTitle}`.slice(0, APPROVAL_TITLE_MAX_LENGTH)
    : toolTitle;
  // The SDK may send only a tool name for shell approvals. Use the actual command as the preview.
  const command =
    (toolName === "Bash" || toolName === "PowerShell") && typeof input.command === "string"
      ? input.command.trim()
      : "";
  // A shell approval shares one preview limit between the command and the SDK description.
  let description = boundedDisplayText(
    options.description,
    command ? Number.POSITIVE_INFINITY : APPROVAL_DESCRIPTION_MAX_LENGTH,
  );
  if (command) {
    description =
      description && description !== command && description !== toolTitle
        ? `${command}\n\n${description}`
        : command;
    if (description.length > APPROVAL_DESCRIPTION_MAX_LENGTH) {
      description = `${description.slice(0, APPROVAL_DESCRIPTION_MAX_LENGTH - 1)}…`;
    }
  }
  const suggestedScope = permissionSuggestionScope(options.suggestions);
  return {
    type: "approval",
    requestId,
    title,
    ...(description && description !== title ? { description } : {}),
    ...(suggestedScope ? { suggestedScope } : {}),
  };
}
