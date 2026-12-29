// State-changing `codexhost extension` commands.
// Every mutation goes through the Host extension RPC service (the same path used
// by the Web UI) with explicit confirmation by default and a local audit trail.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { CliError, currentDataDir, emit, hostRpc } from "./core.mjs";

export function audit(action, id, version, ok, code) {
  const file = path.join(currentDataDir(), "logs", "extension-cli-audit.jsonl");
  const record = {
    ts: new Date().toISOString(),
    action,
    id: id ?? null,
    version: version ?? null,
    ok,
    code: code ?? (ok ? "OK" : "FAILED"),
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // audit is best-effort
  }
}

function formatPlan(action, row, extra = {}) {
  const lines = [
    `Pending change: ${action}`,
    `  id:           ${row.id}`,
    `  name:         ${row.name.en} / ${row.name["zh-CN"]}`,
    `  author:       ${row.author ?? "unknown"}`,
    `  version:      ${extra.targetVersion ?? row.version ?? "unknown"}`,
    `  repository:   ${row.repository ?? "unknown"}`,
    `  trustTier:    ${row.trustTier ?? "unknown"}`,
    `  entryPoints:  ${row.entryPoints.join(", ") || "none"}`,
  ];
  if (row.hasBackend) {
    lines.push("  [!] BACKEND: YES - this extension includes a Node backend hosted by CodexHost");
  } else {
    lines.push("  BACKEND: NO");
  }
  if (extra.note) lines.push(`  note:         ${extra.note}`);
  return lines.join("\n");
}

async function confirm(plans, flags) {
  const text = plans.map((plan) => formatPlan(plan.action, plan.row, plan.extra)).join("\n");
  const prompt = `${text}\n\nProceed? [y/N]: `;
  if (flags.json) process.stderr.write(prompt);
  else process.stdout.write(prompt);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  let answer = "";
  try {
    answer = (await rl.question("")).trim().toLowerCase();
  } catch {
    answer = "";
  } finally {
    rl.close();
  }
  if (answer !== "y" && answer !== "yes") {
    throw new CliError("CONFIRM_DECLINED", 4, "Confirmation declined; no changes were made.");
  }
}

function conflictResult(action, id, err, json) {
  audit(action, id, null, false, err.code);
  emit(
    { ok: false, command: `extension ${action}`, id, error: { code: err.code, message: err.message } },
    json,
    `codexhost ${err.code}: ${err.message}`,
  );
  return err.exitCode;
}

export async function runChange(command, positionals, flags, state) {
  const fullCommand = `extension ${command}`;
  const rawId = command === "update" && flags.all ? null : positionals[0];
  if (command !== "update" || !flags.all) {
    if (!rawId) throw new CliError("INVALID_ARGUMENT", 2, `${command} requires <id>`);
  }
  if (command === "update" && flags.all && rawId) {
    throw new CliError("INVALID_ARGUMENT", 2, "update accepts either <id> or --all, not both");
  }
  let requestedVersion = null;
  let id = rawId;
  if (rawId && rawId.includes("@")) {
    if (command !== "install") {
      throw new CliError("INVALID_ARGUMENT", 2, "only install supports <id>@<version>");
    }
    const at = rawId.indexOf("@");
    id = rawId.slice(0, at);
    requestedVersion = rawId.slice(at + 1);
    if (!id || !requestedVersion) {
      throw new CliError("INVALID_ARGUMENT", 2, "expected <id>@<version>");
    }
  }
  if (!state.catalogOk && command !== "uninstall") {
    throw new CliError(
      "CATALOG_UNAVAILABLE",
      1,
      "Official catalog is unreachable and no local cache is available: " + state.catalogError,
    );
  }
  const row = id ? state.extensions.find((item) => item.id === id) : null;
  const installed = id ? state.installed.get(id) : null;
  const catalogItem = id ? state.catalogMap.get(id) : null;

  // Validate targets and compute no-op before any confirmation or mutation.
  if (command === "install") {
    if (!catalogItem) {
      throw new CliError("NOT_FOUND", 3, `extension '${id}' not found in official catalog`);
    }
    if (requestedVersion && requestedVersion !== "latest" && requestedVersion !== catalogItem.version) {
      throw new CliError(
        "VERSION_NOT_AVAILABLE",
        3,
        `official catalog only keeps the latest version (${catalogItem.version}); installing '${requestedVersion}' is not supported`,
      );
    }
    if (installed && installed.manifest?.version === catalogItem.version) {
      const result = {
        ok: true,
        command: fullCommand,
        action: "install",
        id,
        version: catalogItem.version,
        noop: true,
        message: "already installed at the latest version",
      };
      emit(result, flags.json, `${id} is already installed at ${catalogItem.version} (no-op).`);
      return 0;
    }
    const plans = [{
      action: "install",
      row,
      extra: {
        targetVersion: catalogItem.version,
        note: installed ? `reinstall / replace installed ${installed.manifest?.version}` : undefined,
      },
    }];
    if (!flags.yes) await confirm(plans, flags);
    try {
      const res = await hostRpc("codexhost/extensions/install", { source: { type: "catalog", id } });
      const version = res?.manifest?.version ?? catalogItem.version;
      audit("install", id, version, true);
      const result = {
        ok: true,
        command: fullCommand,
        action: "install",
        id,
        version,
        replaced: Boolean(res?.replaced),
        noop: false,
        digest: res?.digest ?? null,
      };
      emit(result, flags.json, `Installed ${id} ${version}${res?.replaced ? " (replaced)" : ""}.`);
      return 0;
    } catch (err) {
      return conflictResult("install", id, err, flags.json);
    }
  }

  if (command === "enable" || command === "disable") {
    const target = command === "enable";
    if (!installed) throw new CliError("NOT_INSTALLED", 3, `extension '${id}' is not installed`);
    if (Boolean(installed.enabled) === target) {
      const result = {
        ok: true,
        command: fullCommand,
        action: command,
        id,
        noop: true,
        message: `already ${target ? "enabled" : "disabled"}`,
      };
      emit(result, flags.json, `${id} is already ${target ? "enabled" : "disabled"} (no-op).`);
      return 0;
    }
    const plans = [{ action: command, row, extra: { targetVersion: installed.manifest?.version } }];
    if (!flags.yes) await confirm(plans, flags);
    try {
      const res = await hostRpc(`codexhost/extensions/${command}`, {
        id,
        expectedRevision: state.meta.configurationRevision,
      });
      if (res?.state === "revision-conflict") {
        throw new CliError("CONFLICT", 1, "revision-conflict: enabled state changed; re-run to confirm again.");
      }
      audit(command, id, installed.manifest?.version, true);
      const result = {
        ok: true,
        command: fullCommand,
        action: command,
        id,
        noop: false,
        state: res?.state ?? "saved",
      };
      emit(result, flags.json, `${command === "enable" ? "Enabled" : "Disabled"} ${id}.`);
      return 0;
    } catch (err) {
      return conflictResult(command, id, err, flags.json);
    }
  }

  if (command === "uninstall") {
    if (!installed) {
      const result = {
        ok: true,
        command: fullCommand,
        action: "uninstall",
        id: id ?? null,
        noop: true,
        message: "not installed",
      };
      emit(result, flags.json, `${id} is not installed (no-op).`);
      return 0;
    }
    const plans = [{
      action: "uninstall",
      row,
      extra: {
        targetVersion: installed.manifest?.version,
        note: "removes installed extension; settings/data kept unless Host defaults otherwise",
      },
    }];
    if (!flags.yes) await confirm(plans, flags);
    try {
      const res = await hostRpc("codexhost/extensions/uninstall", {
        id,
        expectedDigest: installed.digest,
      });
      audit("uninstall", id, installed.manifest?.version, true);
      const result = {
        ok: true,
        command: fullCommand,
        action: "uninstall",
        id,
        removed: Boolean(res?.removed),
        noop: false,
      };
      emit(result, flags.json, `Uninstalled ${id}.`);
      return 0;
    } catch (err) {
      return conflictResult("uninstall", id, err, flags.json);
    }
  }

  if (command === "update") {
    const targets = flags.all
      ? state.extensions.filter((row) => row.installed && row.updateAvailable)
      : [row];
    if (!flags.all && !installed) {
      throw new CliError("NOT_INSTALLED", 3, `extension '${id}' is not installed`);
    }
    if (flags.all && !targets.length) {
      const result = {
        ok: true,
        command: fullCommand,
        action: "update",
        mode: "all",
        extensions: [],
        noop: true,
        message: "all installed extensions are up to date",
      };
      emit(result, flags.json, "All installed extensions are up to date (no-op).");
      return 0;
    }
    if (!flags.all && !row.updateAvailable) {
      const result = {
        ok: true,
        command: fullCommand,
        action: "update",
        id,
        version: installed.manifest?.version,
        noop: true,
        message: "already up to date",
      };
      emit(result, flags.json, `${id} is already up to date (no-op).`);
      return 0;
    }
    const plans = targets.map((target) => ({
      action: "update",
      row: target,
      extra: { targetVersion: target.latestVersion, note: `${target.version} -> ${target.latestVersion}` },
    }));
    if (!flags.yes) await confirm(plans, flags);
    const results = [];
    for (const target of targets) {
      const cur = state.installed.get(target.id);
      try {
        const res = await hostRpc("codexhost/extensions/update", {
          id: target.id,
          expectedDigest: cur.digest,
          expectedActivationId: cur.activationId,
          source: { type: "catalog", id: target.id },
        });
        const version = res?.manifest?.version ?? target.latestVersion;
        audit("update", target.id, version, true);
        results.push({ id: target.id, ok: true, previousVersion: target.version, version, noop: false });
      } catch (err) {
        audit("update", target.id, null, false, err.code);
        results.push({ id: target.id, ok: false, error: { code: err.code, message: err.message } });
      }
    }
    const failed = results.filter((item) => !item.ok);
    const summary = {
      ok: failed.length === 0,
      command: fullCommand,
      action: "update",
      mode: flags.all ? "all" : "single",
      extensions: results,
      noop: false,
    };
    emit(
      summary,
      flags.json,
      results.map((item) => item.ok
        ? `Updated ${item.id}: ${item.previousVersion} -> ${item.version}`
        : `Failed ${item.id}: ${item.error.code}: ${item.error.message}`).join("\n"),
    );
    return failed.length ? 1 : 0;
  }
  throw new CliError("UNKNOWN_COMMAND", 2, `unknown command '${command}'. Run 'codexhost extension --help' for usage.`);
}
