// Read-only `codexhost extension` commands.
import { CliError, emit, humanTable } from "./core.mjs";

export function validateReadCommand(command, positionals) {
  if (command === "search" && !positionals[0]) {
    throw new CliError("INVALID_ARGUMENT", 2, "search requires <query>");
  }
  if (command === "info" && !positionals[0]) {
    throw new CliError("INVALID_ARGUMENT", 2, "info requires <id>");
  }
}

export async function runRead(command, positionals, flags, category, state) {
  validateReadCommand(command, positionals);
  const fullCommand = `extension ${command}`;
  if (command === "list") {
    let rows = state.extensions;
    if (flags.installed) rows = rows.filter((row) => row.installed);
    if (flags.enabled) rows = rows.filter((row) => row.installed && row.enabled);
    if (flags.disabled) rows = rows.filter((row) => row.installed && !row.enabled);
    emit(
      { ok: true, command: fullCommand, extensions: rows, meta: state.meta },
      flags.json,
      humanTable(rows, state.meta, fullCommand),
    );
    return 0;
  }
  if (command === "search") {
    const query = positionals[0];
    const needle = query.toLowerCase();
    const rows = state.extensions.filter((row) => {
      if (category && !row.categories.includes(category)) return false;
      const desc = row.description || {};
      const haystack = [
        row.id,
        row.name.en,
        row.name["zh-CN"],
        desc.en || "",
        desc["zh-CN"] || "",
        row.repository || "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
    emit(
      {
        ok: true,
        command: fullCommand,
        query,
        category: category ?? null,
        extensions: rows,
        meta: state.meta,
      },
      flags.json,
      humanTable(rows, state.meta, fullCommand),
    );
    return 0;
  }
  if (command === "info") {
    const id = positionals[0];
    const row = state.extensions.find((item) => item.id === id);
    if (!row) {
      throw new CliError(
        "NOT_FOUND",
        3,
        `extension '${id}' not found in catalog or installed extensions`,
      );
    }
    emit(
      { ok: true, command: fullCommand, extension: row, meta: state.meta },
      flags.json,
      humanTable([row], state.meta, fullCommand),
    );
    return 0;
  }
  if (command === "outdated") {
    const rows = state.extensions.filter((row) => row.installed && row.updateAvailable);
    emit(
      { ok: true, command: fullCommand, extensions: rows, meta: state.meta },
      flags.json,
      humanTable(rows, state.meta, fullCommand),
    );
    return 0;
  }
  throw new CliError(
    "UNKNOWN_COMMAND",
    2,
    `unknown command '${command}'. Run 'codexhost extension --help' for usage.`,
  );
}
