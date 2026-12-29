// Dispatcher for `codexhost extension` (alias: `codexhost plugin`).
import { CliError, READ_COMMANDS, loadState, parseArgs, usage } from "./core.mjs";
import { runRead, validateReadCommand } from "./read.mjs";

export async function run(argv = process.argv.slice(2)) {
  const { command, positionals, flags, category } = parseArgs(argv);
  if (flags.help || !command) {
    console.log(usage({ mutations: false }));
    return 0;
  }
  if (!READ_COMMANDS.has(command)) {
    throw new CliError(
      "UNKNOWN_COMMAND",
      2,
      `unknown command '${command}'. Run 'codexhost extension --help' for usage.`,
    );
  }
  validateReadCommand(command, positionals);
  const state = await loadState();
  if (!state.catalogOk) {
    throw new CliError(
      "CATALOG_UNAVAILABLE",
      1,
      "Official catalog is unreachable and no local cache is available: " + state.catalogError,
    );
  }
  return await runRead(command, positionals, flags, category, state);
}
