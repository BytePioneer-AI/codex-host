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
  // `list --installed` only needs Host's installed-extension state; a catalog
  // failure (with no cache) must not hide extensions that are already installed.
  if (!state.catalogOk && !(command === "list" && flags.installed)) {
    throw new CliError(
      "CATALOG_UNAVAILABLE",
      1,
      "Official catalog is unreachable and no local cache is available: " + state.catalogError,
    );
  }
  return await runRead(command, positionals, flags, category, state);
}
