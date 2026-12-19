import { dispatchRuntime } from "./runtime-entry.js";

process.exitCode = await dispatchRuntime(process.argv.slice(2), import.meta.url, false);
