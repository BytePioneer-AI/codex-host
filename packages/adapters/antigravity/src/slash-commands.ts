import type { HarnessCommandInvocation, HarnessResult } from "@codexhost/harness-adapter";
import {
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
  type HarnessCommandDescriptor,
} from "@codexhost/shared-contracts";

export const ANTIGRAVITY_COMMAND_CATALOG: HarnessCommandCatalog = harnessCommandCatalogSchema.parse(
  {
    commands: [
      {
        id: "antigravity.plan",
        invocation: "/plan",
        label: "Plan",
        description: "Plan an implementation, breakdown, or architecture",
        argumentMode: "text",
      },
      {
        id: "antigravity.goal",
        invocation: "/goal",
        label: "Goal",
        description: "Define high-level objectives and constraints",
        argumentMode: "text",
      },
      {
        id: "antigravity.browser",
        invocation: "/browser",
        label: "Browser",
        description: "Navigate or interact with web resources",
        argumentMode: "text",
      },
      {
        id: "antigravity.grill-me",
        invocation: "/grill-me",
        label: "Grill Me",
        description: "Stress-test assumptions and critique implementation proposals",
        argumentMode: "text",
      },
      {
        id: "antigravity.boost",
        invocation: "/boost",
        label: "Boost",
        description: "Boost reasoning depth and exhaustive verification",
        argumentMode: "text",
      },
      {
        id: "antigravity.learn",
        invocation: "/learn",
        label: "Learn",
        description: "Extract learnings, conventions, and workspace guidelines",
        argumentMode: "text",
      },
      {
        id: "antigravity.schedule",
        invocation: "/schedule",
        label: "Schedule",
        description: "Schedule recurring or delayed tasks",
        argumentMode: "text",
      },
      {
        id: "antigravity.compact",
        invocation: "/compact",
        label: "Compact",
        description: "Summarize the conversation to free up context",
        argumentMode: "text",
      },
      {
        id: "antigravity.help",
        invocation: "/help",
        label: "Help",
        description: "Display available Antigravity slash commands and guidance",
        argumentMode: "text",
      },
    ],
  },
);

export function findAntigravityCommandDescriptor(
  commandId: string,
  catalog: HarnessCommandCatalog = ANTIGRAVITY_COMMAND_CATALOG,
): HarnessCommandDescriptor | undefined {
  return catalog.commands.find(
    (command) =>
      command.id === commandId ||
      command.invocation === commandId ||
      command.id === `antigravity.${commandId}`,
  );
}

export function parseAndFormatAntigravityCommand(
  command: HarnessCommandInvocation,
  catalog: HarnessCommandCatalog = ANTIGRAVITY_COMMAND_CATALOG,
): HarnessResult<{ prompt: string; descriptor: HarnessCommandDescriptor }> {
  const descriptor = findAntigravityCommandDescriptor(command.commandId, catalog);
  if (!descriptor) {
    return {
      ok: false,
      error: {
        code: "unsupported",
        message: `Antigravity does not expose Harness command '${command.commandId}'`,
        retryable: false,
      },
    };
  }

  const args = command.arguments;
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
    return {
      ok: false,
      error: {
        code: "invalidRequest",
        message: "Antigravity command arguments must be an object",
        retryable: false,
      },
    };
  }

  if (args) {
    if (Object.keys(args).some((key) => key !== "text")) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Antigravity command has an unknown argument",
          retryable: false,
        },
      };
    }
    if (args.text !== undefined && typeof args.text !== "string") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Antigravity command argument 'text' must be a string",
          retryable: false,
        },
      };
    }
  }

  const text = typeof args?.text === "string" ? args.text.trim() : "";
  if (descriptor.argumentMode === "none" && text) {
    return {
      ok: false,
      error: {
        code: "invalidRequest",
        message: "This Antigravity command takes no arguments",
        retryable: false,
      },
    };
  }
  const prompt = text.length > 0 ? `${descriptor.invocation} ${text}` : descriptor.invocation;

  return {
    ok: true,
    value: { prompt, descriptor },
  };
}

/** Format a built-in or live ACP command invocation into its slash prompt text. */
export async function resolveAntigravityCommandPrompt(
  invocation: HarnessCommandInvocation,
  resolveCatalog: () => Promise<HarnessCommandCatalog>,
): Promise<HarnessResult<string>> {
  const formatted = parseAndFormatAntigravityCommand(invocation);
  if (formatted.ok) return { ok: true, value: formatted.value.prompt };
  if (formatted.error.code !== "unsupported") return formatted;
  const catalog = await resolveCatalog();
  const descriptor = catalog.commands.find(
    (command) => command.id === invocation.commandId || command.invocation === invocation.commandId,
  );
  if (!descriptor) return formatted;
  const args = invocation.arguments ?? {};
  if (
    Object.keys(args).some((key) => key !== "text") ||
    (args.text !== undefined && typeof args.text !== "string")
  ) {
    return {
      ok: false,
      error: {
        code: "invalidRequest",
        message: "Command accepts only a text argument",
        retryable: false,
      },
    };
  }
  const text = typeof args.text === "string" ? args.text.trim() : "";
  return { ok: true, value: text ? `${descriptor.invocation} ${text}` : descriptor.invocation };
}
