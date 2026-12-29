#!/usr/bin/env node
import { CliError, emit } from "./core.mjs";
import { run } from "./index.mjs";
import { audit } from "./mutate.mjs";

try {
  process.exitCode = await run();
} catch (err) {
  const ce = err instanceof CliError ? err : new CliError("HOST_ERROR", 1, err?.message || String(err));
  if (ce.code === "CONFIRM_DECLINED") {
    const argv = process.argv.slice(2);
    const base = argv[0] === "extension" || argv[0] === "plugin" ? argv.slice(1) : argv;
    audit(base[0], base[1]?.split("@")[0] ?? null, null, false, ce.code);
  }
  if (process.argv.includes("--json")) {
    emit({ ok: false, error: { code: ce.code, message: ce.message } }, true, "");
  } else {
    console.error(`codexhost ${ce.code}: ${ce.message}`);
  }
  process.exitCode = ce.exitCode;
}
