import type { CanUseTool, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { redactMultilineSecrets } from "@codexhost/harness-adapter";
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

function previewPrefix(text: string, maxLength: number): string {
  return text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/u, "");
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
  const isShell = toolName === "Bash" || toolName === "PowerShell";
  const toolTitle = [options.title, options.displayName, options.description, toolName]
    .map((value) => boundedDisplayText(value, APPROVAL_TITLE_MAX_LENGTH))
    .find((value): value is string => value !== null);
  if (!toolTitle) return null;
  const displayTitle = isShell ? redactMultilineSecrets(toolTitle).trim() || toolName : toolTitle;
  // Name the Workflow agent asking, since several agents may ask for the same tool at once.
  const title = previewPrefix(
    agentLabel ? `${agentLabel}: ${displayTitle}` : displayTitle,
    APPROVAL_TITLE_MAX_LENGTH,
  );
  const command = isShell && typeof input.command === "string" ? input.command.trim() : "";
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
  }
  // Only a redacted display preview crosses the Adapter boundary; the pending input stays intact.
  if (isShell && description) {
    description = redactMultilineSecrets(description);
  }
  if (description && description.length > APPROVAL_DESCRIPTION_MAX_LENGTH) {
    description = `${previewPrefix(description, APPROVAL_DESCRIPTION_MAX_LENGTH - 1)}…`;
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
