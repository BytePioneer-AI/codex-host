// Shared core for the `codexhost extension` CLI command group.
// Thin CLI over the existing Host extension JSON-RPC service. It never reads or
// writes installed extension files directly; all state lives in the Host.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const CATEGORIES = new Set([
  "appearance",
  "interface",
  "workflow",
  "analytics",
  "integrations",
  "tools",
]);
export const ENTRY_KEYS = ["page", "widget", "desktop", "web", "backend"];
export const READ_COMMANDS = new Set(["list", "search", "info", "outdated"]);
export const CHANGE_COMMANDS = new Set(["install", "enable", "disable", "update", "uninstall"]);

export class CliError extends Error {
  constructor(code, exitCode, message) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function usage({ mutations = false } = {}) {
  const lines = [
    "usage:",
    "  codexhost extension list [--installed] [--enabled | --disabled] [--json]",
    "  codexhost extension search <query> [--category <category>] [--json]",
    "  codexhost extension info <id> [--json]",
    "  codexhost extension outdated [--json]",
  ];
  if (mutations) {
    lines.push(
      "  codexhost extension install <id>[@<version>] [--yes] [--json]",
      "  codexhost extension enable <id> [--yes] [--json]",
      "  codexhost extension disable <id> [--yes] [--json]",
      "  codexhost extension update (<id> | --all) [--yes] [--json]",
      "  codexhost extension uninstall <id> [--yes] [--json]",
    );
  }
  lines.push(
    "",
    "  alias: codexhost plugin ...",
    "  categories: appearance, interface, workflow, analytics, integrations, tools",
    "  exit codes: 0 ok, 1 general failure, 2 usage error, 3 not found,",
  );
  if (mutations) {
    lines.push("             4 confirmation declined, 5 host unreachable");
  } else {
    lines.push("             5 host unreachable");
  }
  return lines.join("\n");
}

export function parseArgs(argv) {
  let args = [...argv];
  if (args[0] === "extension" || args[0] === "plugin") args = args.slice(1);
  const flags = {
    json: false,
    yes: false,
    installed: false,
    enabled: false,
    disabled: false,
    all: false,
    help: false,
  };
  const positionals = [];
  let category;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") flags.json = true;
    else if (arg === "--yes") flags.yes = true;
    else if (arg === "--installed") flags.installed = true;
    else if (arg === "--enabled") flags.enabled = true;
    else if (arg === "--disabled") flags.disabled = true;
    else if (arg === "--all") flags.all = true;
    else if (arg === "--category") {
      if (i + 1 >= args.length) {
        throw new CliError("INVALID_ARGUMENT", 2, "--category requires a value");
      }
      category = args[++i];
    } else if (arg.startsWith("--category=")) {
      category = arg.slice("--category=".length);
    } else if (arg === "--help" || arg === "-h") flags.help = true;
    else if (arg.startsWith("--")) {
      throw new CliError("INVALID_ARGUMENT", 2, `unknown option '${arg}'`);
    } else positionals.push(arg);
  }
  if (category !== undefined && !CATEGORIES.has(category)) {
    throw new CliError(
      "INVALID_CATEGORY",
      2,
      `invalid category '${category}'. Allowed: ${[...CATEGORIES].join(", ")}`,
    );
  }
  if (flags.enabled && flags.disabled) {
    throw new CliError("INVALID_ARGUMENT", 2, "--enabled and --disabled are mutually exclusive");
  }
  return { command: positionals[0], positionals: positionals.slice(1), flags, category };
}

export function dataDirs() {
  const dirs = [];
  if (process.env.CODEXHOST_DATA_DIR) dirs.push(process.env.CODEXHOST_DATA_DIR);
  dirs.push(path.join(homedir(), ".codexhost"));
  return [...new Set(dirs)];
}

let activeDataDir = null;

export function currentDataDir() {
  return activeDataDir || dataDirs()[0];
}

function readToken(dir) {
  const file = path.join(dir, "web", "auth.json");
  if (!existsSync(file)) return null;
  try {
    const token = JSON.parse(readFileSync(file, "utf8"))?.token;
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

function readyRpcUrl(dir) {
  for (const name of ["web-service-ready.json", "web-service-node-ready.json"]) {
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    try {
      const ready = JSON.parse(readFileSync(file, "utf8"));
      if (typeof ready.address !== "string" || !ready.address) continue;
      const url = new URL(ready.address);
      url.pathname = "/api/ch/v1/rpc";
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      // fall back to the next source
    }
  }
  return null;
}

export function rpcUrl(dir) {
  const ready = readyRpcUrl(dir);
  if (ready) return ready;
  const service = path.join(dir, "web", "service.json");
  let host = "127.0.0.1";
  let port = 4400;
  if (existsSync(service)) {
    try {
      const info = JSON.parse(readFileSync(service, "utf8"));
      if (typeof info.host === "string" && info.host.trim()) host = info.host.trim();
      const savedPort = Number(info.port);
      if (Number.isInteger(savedPort) && savedPort > 0 && savedPort < 65536) port = savedPort;
    } catch {
      // fall back to defaults
    }
  }
  const bareHost = host.replace(/^\[(.*)\]$/u, "$1");
  const connectHost =
    bareHost === "0.0.0.0"
      ? "127.0.0.1"
      : bareHost === "::"
        ? "[::1]"
        : bareHost.includes(":")
          ? `[${bareHost}]`
          : bareHost;
  return `http://${connectHost}:${port}/api/ch/v1/rpc`;
}

export async function hostRpc(method, params = {}) {
  let lastError = null;
  let response = null;
  for (const dir of dataDirs()) {
    const token = readToken(dir);
    if (!token) {
      lastError = new CliError(
        "HOST_UNREACHABLE",
        5,
        "Host auth token not found; start CodexHost Desktop/Web first",
      );
      continue;
    }
    const url = rpcUrl(dir);
    try {
      const candidate = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout(180000),
      });
      if (candidate.status === 401 || candidate.status === 403) {
        lastError = new CliError(
          "HOST_UNREACHABLE",
          5,
          `Host rejected CLI credentials at ${url} (HTTP ${candidate.status}); restart CodexHost Desktop/Web`,
        );
        continue;
      }
      response = candidate;
      activeDataDir = dir;
      break;
    } catch (err) {
      lastError = new CliError(
        "HOST_UNREACHABLE",
        5,
        `Host is not running or unreachable at ${url} (${err.message})`,
      );
    }
  }
  if (!response) {
    throw lastError || new CliError("HOST_UNREACHABLE", 5, "Host is not running or unreachable");
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new CliError(
      "HOST_ERROR",
      1,
      `Host returned non-JSON response (HTTP ${response.status})`,
    );
  }
  if (!response.ok || payload.error) {
    const err = payload.error || {};
    const code = typeof err.code === "string" ? err.code : `HTTP_${response.status}`;
    const message = err.message || "Host request failed";
    if (/conflict|changed|revision|activation/i.test(message)) {
      throw new CliError(
        "CONFLICT",
        1,
        `${message}. State changed after confirmation; re-run to confirm again.`,
      );
    }
    throw new CliError(code, 1, message);
  }
  return payload.result;
}

const VERSION_PATTERN =
  /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/iu;

export function compareVersions(a, b) {
  const parse = (value) => {
    const match = VERSION_PATTERN.exec(String(value ?? "").trim());
    if (!match) return null;
    return {
      numbers: [BigInt(match[1]), BigInt(match[2] ?? "0"), BigInt(match[3] ?? "0")],
      pre: match[4] ? match[4].split(".") : null,
    };
  };
  const left = parse(a);
  const right = parse(b);
  // Match the Host: unknown version formats never signal an update.
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index += 1) {
    const x = left.numbers[index];
    const y = right.numbers[index];
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!left.pre || !right.pre) return !left.pre === !right.pre ? 0 : left.pre ? -1 : 1;
  for (let index = 0; index < left.pre.length; index += 1) {
    const x = left.pre[index];
    const y = right.pre[index];
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/u.test(x);
    const yNumeric = /^\d+$/u.test(y);
    if (xNumeric && yNumeric) {
      const leftNumber = BigInt(x);
      const rightNumber = BigInt(y);
      if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return left.pre.length === right.pre.length ? 0 : left.pre.length < right.pre.length ? -1 : 1;
}

function entryPointsFromApis(apis) {
  if (apis && typeof apis === "object") return ENTRY_KEYS.filter((key) => Object.hasOwn(apis, key));
  return [];
}

export function buildSummary(installedItem, catalogItem) {
  const manifest = installedItem?.manifest || catalogItem || {};
  const id = installedItem?.id || catalogItem?.id;
  const version = manifest.version || catalogItem?.version || null;
  const latestVersion = catalogItem?.version || version;
  const entryPoints = installedItem?.manifest
    ? ENTRY_KEYS.filter((key) => Object.hasOwn(installedItem.manifest, key))
    : entryPointsFromApis(catalogItem?.apis);
  const name = manifest.name || catalogItem?.name || { en: id, "zh-CN": id };
  return {
    id,
    name: { en: name.en || id, "zh-CN": name["zh-CN"] || name.en || id },
    description: manifest.description || catalogItem?.description || { en: "", "zh-CN": "" },
    version,
    latestVersion,
    updateAvailable: Boolean(
      installedItem && catalogItem && compareVersions(catalogItem.version, version) > 0,
    ),
    installed: Boolean(installedItem),
    enabled: Boolean(installedItem?.enabled),
    trustTier: catalogItem?.trustTier ?? null,
    categories: manifest.categories || catalogItem?.categories || [],
    entryPoints,
    hasBackend: entryPoints.includes("backend"),
    repository: manifest.repository || catalogItem?.repository || null,
    author: manifest.author || catalogItem?.author || null,
    minCodexHostVersion: catalogItem?.minCodexHostVersion || manifest.minCodexHostVersion || null,
    installedAt: installedItem?.installedAt || null,
    source: installedItem?.source || { type: "catalog", id },
  };
}

export async function loadState() {
  let list;
  try {
    list = await hostRpc("codexhost/extensions/list", {});
  } catch (err) {
    if (err.exitCode === 5) throw err;
    throw new CliError(
      "HOST_ERROR",
      1,
      "Failed to read installed extensions from Host: " + err.message,
    );
  }
  let catalog = null;
  let catalogSource = "host";
  let catalogOk = true;
  let catalogError = null;
  try {
    catalog = await hostRpc("codexhost/extensions/catalog", {});
  } catch (err) {
    if (err.exitCode === 5) throw err;
    catalogOk = false;
    catalogError = err.message;
    const cacheFile = path.join(currentDataDir(), "cache", "host-extension-catalog.v2.json");
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
        if (Array.isArray(cached.extensions)) {
          catalog = {
            schemaVersion: cached.schemaVersion ?? 2,
            generatedAt: cached.generatedAt ?? null,
            extensions: cached.extensions,
            catalogUrl: typeof cached.catalogUrl === "string" ? cached.catalogUrl : null,
            fetchedAt: typeof cached.fetchedAt === "string" ? cached.fetchedAt : null,
            cached: true,
            stale: true,
          };
          catalogSource = "local-cache";
          catalogOk = true;
          catalogError = null;
        }
      } catch {
        // ignore invalid cache
      }
    }
  }
  const installed = new Map((list.extensions || []).map((item) => [item.id, item]));
  const catalogMap = new Map((catalog?.extensions || []).map((item) => [item.id, item]));
  const ids = new Set([...installed.keys(), ...catalogMap.keys()]);
  const extensions = [...ids]
    .sort()
    .map((id) => buildSummary(installed.get(id), catalogMap.get(id)));
  const meta = {
    installedRevision: list.revision ?? null,
    configurationRevision: list.configuration?.revision ?? null,
    catalogCached: Boolean(catalog?.cached),
    catalogStale: Boolean(catalog?.stale),
    catalogFetchedAt: catalog?.fetchedAt ?? null,
    catalogGeneratedAt: catalog?.generatedAt ?? null,
    catalogUrl: catalog?.catalogUrl ?? null,
    catalogSource,
    diagnostics: list.diagnostics || [],
  };
  return { extensions, installed, catalogMap, meta, catalogOk, catalogError };
}

export function humanTable(rows, meta, command) {
  const titles = {
    "extension list": "Extensions",
    "extension search": "Search results",
    "extension info": "Extension info",
    "extension outdated": "Outdated extensions",
  };
  const title = titles[command] || "Extensions";
  const lines = [];
  if (!rows.length) {
    lines.push(`${title}: none`);
  } else {
    const width = {
      id: Math.max(2, ...rows.map((row) => row.id.length)),
      version: Math.max(7, ...rows.map((row) => String(row.version || "-").length)),
      latest: Math.max(6, ...rows.map((row) => String(row.latestVersion || "-").length)),
    };
    lines.push(`${title} (${rows.length}):`);
    for (const row of rows) {
      const flags = [
        row.installed ? "installed" : "available",
        row.installed ? (row.enabled ? "enabled" : "disabled") : "-",
        row.updateAvailable ? "UPDATE" : "-",
        `trust=${row.trustTier ?? "unknown"}`,
        row.hasBackend ? "BACKEND" : "no-backend",
      ].join(" | ");
      lines.push(
        `  ${row.id.padEnd(width.id)}  ${String(row.version || "-").padEnd(width.version)}  ` +
          `latest=${String(row.latestVersion || "-").padEnd(width.latest)}  ${flags}`,
      );
    }
  }
  if (meta.catalogStale || meta.catalogCached) {
    lines.push(
      `catalog cache: cached=${meta.catalogCached} stale=${meta.catalogStale} ` +
        `fetchedAt=${meta.catalogFetchedAt ?? "unknown"} source=${meta.catalogSource}`,
    );
  }
  return lines.join("\n");
}

export function emit(result, json, human) {
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.log(human);
}
