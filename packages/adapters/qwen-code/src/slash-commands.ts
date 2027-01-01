import { LiveHarnessCommandCatalog, type LiveHarnessCommand } from "@codexhost/harness-adapter";
import {
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
} from "@codexhost/shared-contracts";

export const QWEN_CODE_COMPRESS_COMMAND_ID = "qwen.compress";
export const QWEN_CODE_LIVE_COMMAND_ID_PREFIX = "qwen.slash.";

export const QWEN_CODE_COMMAND_CATALOG: HarnessCommandCatalog = harnessCommandCatalogSchema.parse({
  commands: [
    {
      id: QWEN_CODE_COMPRESS_COMMAND_ID,
      invocation: "/compress",
      label: "Compress",
      description: "Compress conversation context by replacing history with a summary.",
      argumentMode: "text",
    },
  ],
  source: "static",
});

export interface QwenCodeLiveCommandsSnapshot {
  readonly commands: readonly LiveHarnessCommand[];
  readonly skillNames: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCommandName(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^\/+/u, "") : "";
}

function parseCommandEntries(sources: readonly unknown[]): LiveHarnessCommand[] {
  const byName = new Map<string, LiveHarnessCommand>();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      let name = "";
      let description: string | undefined;
      if (typeof entry === "string") {
        name = normalizeCommandName(entry);
      } else if (isRecord(entry)) {
        name = normalizeCommandName(entry.name);
        if (typeof entry.description === "string") {
          const trimmed = entry.description.trim();
          if (trimmed.length > 0) description = trimmed;
        }
      }
      if (!name) continue;
      const existing = byName.get(name);
      if (!existing) {
        byName.set(name, description ? { name, description } : { name });
      } else if (!existing.description && description) {
        byName.set(name, { name, description });
      }
    }
  }
  return [...byName.values()];
}

function parseSkillNames(sources: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      const name =
        typeof entry === "string"
          ? normalizeCommandName(entry)
          : isRecord(entry)
            ? normalizeCommandName(entry.name)
            : "";
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Extracts live slash commands and native skill names from a Qwen Code
 * `system.init` SDK message. Returns null when the message carries neither
 * `slash_commands` nor `supported_commands`.
 */
export function parseQwenCodeInitCommands(message: unknown): QwenCodeLiveCommandsSnapshot | null {
  if (!isRecord(message)) return null;
  const hasSlashCommands = Array.isArray(message.slash_commands);
  const hasSupportedCommands = Array.isArray(message.supported_commands);
  if (!hasSlashCommands && !hasSupportedCommands) return null;
  const commands = parseCommandEntries([message.slash_commands, message.supported_commands]);
  const skillNames = parseSkillNames([message.skills, message.availableSkills]);
  return { commands, skillNames };
}

/**
 * Extracts live slash commands from a `supported_commands` control response.
 * Returns null when the response has no usable commands so callers stay on the
 * static catalog until `system.init` arrives.
 */
export function parseQwenCodeSupportedCommandsResponse(
  response: unknown,
): QwenCodeLiveCommandsSnapshot | null {
  if (Array.isArray(response)) {
    const commands = parseCommandEntries([response]);
    return commands.length > 0 ? { commands, skillNames: new Set() } : null;
  }
  if (!isRecord(response)) return null;
  const commands = parseCommandEntries([
    response.commands,
    response.slash_commands,
    response.supported_commands,
    response.availableCommands,
  ]);
  if (commands.length === 0) return null;
  const skillNames = parseSkillNames([response.skills, response.availableSkills]);
  return { commands, skillNames };
}

/**
 * Per-session live command catalog for Qwen Code.
 *
 * Starts with the immutable static built-in catalog (`source: "static"`) and
 * switches to `source: "live"` once the native Session reports its commands,
 * preserving `/compress` built-in priority and hiding native skill names from
 * the `/` menu.
 */
export class QwenCodeSessionCommandCatalog {
  readonly #live = new LiveHarnessCommandCatalog({
    idPrefix: QWEN_CODE_LIVE_COMMAND_ID_PREFIX,
    builtIns: QWEN_CODE_COMMAND_CATALOG,
  });
  #catalog: HarnessCommandCatalog = QWEN_CODE_COMMAND_CATALOG;

  get catalog(): HarnessCommandCatalog {
    return this.#catalog;
  }

  update(snapshot: QwenCodeLiveCommandsSnapshot | null): HarnessCommandCatalog {
    if (snapshot === null) {
      this.#live.update(null);
      this.#catalog = QWEN_CODE_COMMAND_CATALOG;
      return this.#catalog;
    }
    const excludedSkills = new Set<string>();
    for (const skill of snapshot.skillNames) {
      const normalized = normalizeCommandName(skill);
      if (normalized) excludedSkills.add(normalized);
    }
    const visibleCommands: LiveHarnessCommand[] = [];
    for (const command of snapshot.commands) {
      const name = normalizeCommandName(command.name);
      if (!name || excludedSkills.has(name)) continue;
      visibleCommands.push(
        command.description !== undefined ? { name, description: command.description } : { name },
      );
    }
    const merged = this.#live.update(visibleCommands);
    this.#catalog = { ...merged, source: "live" };
    return this.#catalog;
  }

  promptFor(commandId: string, argumentText: unknown): string | null {
    return this.#live.promptFor(commandId, argumentText);
  }
}
