import { BUILTIN_ROLE_AVATAR_IDS, roleAccentColorSchema } from "@codexhost/shared-contracts";
import { parseDelegationArguments } from "./delegation-cli-options.js";
import { DelegationControlError } from "./delegation-types.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { RoleStore, type RoleDirectoryInspection } from "./role-store.js";

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

export type RoleCliFormat = "json" | "compact" | "text";

export function roleFormatReferenceHelp(): string {
  const builtinAvatars = BUILTIN_ROLE_AVATAR_IDS.map((id) => `builtin:${id}`).join(", ");
  const accentColors = roleAccentColorSchema.options.join(", ");
  return `Role file format (<codexhost-data-dir>/roles/<slug>.md, honoring CODEXHOST_DATA_DIR):
  Filename stem is the Role slug and must match /^[a-z0-9][a-z0-9-]{0,63}$/.
  Files use YAML frontmatter followed by Markdown instructions:

  ---
  name: Code Reviewer
  description: High-signal static code review.
  harnessId: codex
  avatar: builtin:reviewer-otter
  accentColor: sage
  model: gpt-5.4
  thinkingOptionId: high
  ---

  # Instructions
  Review diffs read-only and report actionable defects.

Fields:
  Required: name (non-empty), description (string), harnessId, avatar, accentColor.
  Optional: model, thinkingOptionId, updatedAt (ISO-8601 datetime; defaults to file mtime if omitted).
  Body: Markdown instructions after the closing --- (may be empty).

Valid values:
  accentColor: ${accentColors}
  avatar:
    Built-in: ${builtinAvatars}
    Custom: custom:<filename> (matching /^[a-zA-Z0-9_-]{1,64}\\.(png|jpg|jpeg|webp)$/ under <codexhost-data-dir>/role-avatars/)
  harnessId / model / thinkingOptionId:
    Run 'codexhost harness list' to list available Harnesses, and 'codexhost harness inspect <harnessId>' to inspect valid model IDs (including advertised ~fast / ~ultrafast tiers) and thinkingOptionId values.
    When creating a new Role, ask the user which Agent (Harness) and model they want to use before writing the file.

Notes:
  role list and role check read local files directly without requiring a running Host.
  Edits, additions, or deletions of roles/<slug>.md are watched by the Host and hot-reload in Web and Desktop automatically.`;
}

function parseFormat(options: ReadonlyMap<string, string>): RoleCliFormat {
  const format = options.get("--format") ?? "json";
  if (format !== "json" && format !== "compact" && format !== "text") {
    throw invalid("--format must be json, compact or text");
  }
  return format;
}

function assertOnlyFormatOption(options: ReadonlyMap<string, string>): void {
  for (const option of options.keys()) {
    if (option !== "--format") {
      throw invalid(`Unknown option '${option}'`);
    }
  }
}

function renderListOutput(format: RoleCliFormat, inspection: RoleDirectoryInspection): string {
  if (format === "text") {
    const lines = [`directory: ${inspection.directory}`];
    if (inspection.roles.length === 0) {
      lines.push("roles (0): (none)");
    } else {
      lines.push(`roles (${inspection.roles.length}):`);
      for (const { role, filePath } of inspection.roles) {
        const parts = [`  ${role.slug}`, role.name, `harness=${role.harnessId}`];
        if (role.model !== undefined) parts.push(`model=${role.model}`);
        if (role.thinkingOptionId !== undefined) parts.push(`thinking=${role.thinkingOptionId}`);
        parts.push(`file=${filePath}`);
        lines.push(parts.join("  "));
      }
    }
    if (inspection.invalid.length > 0) {
      lines.push(`invalid (${inspection.invalid.length}):`);
      for (const item of inspection.invalid) {
        lines.push(`  ${item.fileName}  ${item.filePath}  error: ${item.error}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  const payload =
    format === "compact"
      ? {
          directory: inspection.directory,
          roles: inspection.roles.map(({ role, filePath }) => ({
            slug: role.slug,
            name: role.name,
            harnessId: role.harnessId,
            ...(role.model !== undefined ? { model: role.model } : {}),
            ...(role.thinkingOptionId !== undefined
              ? { thinkingOptionId: role.thinkingOptionId }
              : {}),
            filePath,
          })),
          invalid: inspection.invalid,
        }
      : {
          directory: inspection.directory,
          roles: inspection.roles.map(({ role, filePath }) => ({
            ...role,
            filePath,
          })),
          invalid: inspection.invalid,
        };
  return `${JSON.stringify(payload, null, format === "json" ? 2 : 0)}\n`;
}

function renderCheckOutput(format: RoleCliFormat, inspection: RoleDirectoryInspection): string {
  const ok = inspection.invalid.length === 0;
  const checked = inspection.roles.length + inspection.invalid.length;
  if (format === "text") {
    const lines = [
      ok
        ? `ok: ${checked} role file(s) valid in ${inspection.directory}`
        : `failed: ${inspection.roles.length} valid, ${inspection.invalid.length} invalid in ${inspection.directory}`,
    ];
    for (const { role, filePath } of inspection.roles) {
      lines.push(`  OK    ${role.slug}  ${role.name}  (${filePath})`);
    }
    for (const item of inspection.invalid) {
      lines.push(`  FAIL  ${item.fileName}  (${item.filePath}): ${item.error}`);
    }
    return `${lines.join("\n")}\n`;
  }

  const payload = {
    ok,
    directory: inspection.directory,
    checked,
    valid: inspection.roles.map(({ role, fileName, filePath }) => ({
      slug: role.slug,
      name: role.name,
      harnessId: role.harnessId,
      ...(role.model !== undefined ? { model: role.model } : {}),
      ...(role.thinkingOptionId !== undefined ? { thinkingOptionId: role.thinkingOptionId } : {}),
      fileName,
      filePath,
    })),
    invalid: inspection.invalid,
  };
  return `${JSON.stringify(payload, null, format === "json" ? 2 : 0)}\n`;
}

export async function runRoleCli(input: {
  command: string | undefined;
  arguments: string[];
  environment: NodeJS.ProcessEnv;
  cwd?: string;
}): Promise<{ exitCode: number; output: string }> {
  const store = new RoleStore({
    codexhostHome: codexhostDataDirectory(input.environment),
  });

  if (input.command === "list") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    if (positionals.length > 0) throw invalid("role list accepts no positional arguments");
    const format = parseFormat(options);
    assertOnlyFormatOption(options);
    const inspection = await store.inspectDirectory();
    return {
      exitCode: 0,
      output: renderListOutput(format, inspection),
    };
  }

  if (input.command === "check") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    if (positionals.length > 1) {
      throw invalid("role check accepts at most one <slug-or-file> argument");
    }
    const format = parseFormat(options);
    assertOnlyFormatOption(options);
    const target = positionals[0];
    const inspection =
      target !== undefined
        ? await store.checkTarget(target, input.cwd)
        : await store.inspectDirectory();
    return {
      exitCode: inspection.invalid.length === 0 ? 0 : 1,
      output: renderCheckOutput(format, inspection),
    };
  }

  throw invalid("Use role list or role check; see role --help");
}
