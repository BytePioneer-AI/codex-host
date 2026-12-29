#!/usr/bin/env node
import { CliError, emit } from "./core.mjs";
import { run } from "./index.mjs";

try {
  process.exitCode = await run();
} catch (err) {
  const ce =
    err instanceof CliError ? err : new CliError("HOST_ERROR", 1, err?.message || String(err));
  if (process.argv.includes("--json")) {
    emit({ ok: false, error: { code: ce.code, message: ce.message } }, true, "");
  } else {
    console.error(`codexhost ${ce.code}: ${ce.message}`);
  }
  process.exitCode = ce.exitCode;
}
