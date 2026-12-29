// Dispatcher for `codexhost extension` (alias: `codexhost plugin`).
import {
  CHANGE_COMMANDS,
  CliError,
  READ_COMMANDS,
  loadState,
  parseArgs,
  usage,
} from "./core.mjs";
import { runRead } from "./read.mjs";

export async function run(argv = process.argv.slice(2)) {
  const { command, positionals, flags, category } = parseArgs(argv);
  if (flags.help || !command) {
    console.log(usage({ mutations: true }));
    return 0;
  }
  if (READ_COMMANDS.has(command) || CHANGE_COMMANDS.has(command)) {
    const state = await loadState();
    if (!state.catalogOk && (command !== "list" || !(flags.installed || flags.enabled || flags.disabled))) {
      throw new CliError(
        "CATALOG_UNAVAILABLE",
        1,
        "Official catalog is unreachable and no local cache is available: " + state.catalogError,
      );
    }
    if (READ_COMMANDS.has(command)) {
      return await runRead(command, positionals, flags, category, state);
    }
    const { runChange } = await import("./mutate.mjs");
    return await runChange(command, positionals, flags, state);
  }
  throw new CliError(
    "UNKNOWN_COMMAND",
    2,
    `unknown command '${command}'. Run 'codexhost extension --help' for usage.`,
  );
}
