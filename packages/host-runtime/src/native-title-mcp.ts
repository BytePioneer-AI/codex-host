import type { JsonObject, JsonValue } from "@codexhost/protocol-core";

const MCP_SERVER_PREFIX = "mcp_servers.";
const SAFE_MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/u;
const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Native app-server splits override keys at each dot, without TOML quote handling.
export function mcpDisableKey(name: string): string | undefined {
  return SAFE_MCP_SERVER_NAME.test(name) ? `${MCP_SERVER_PREFIX}${name}.enabled` : undefined;
}

/** Extracts MCP server names defined in base or session config from a `config/read` reply. */
export function configuredMcpServerNames(
  response: JsonValue | undefined,
): ReadonlySet<string> | undefined {
  if (!isObject(response) || isObject(response.error) || !isObject(response.result))
    return undefined;
  const config = response.result.config;
  if (!isObject(config)) return undefined;
  if (config.mcp_servers === undefined || config.mcp_servers === null) return new Set();
  if (!isObject(config.mcp_servers)) return undefined;
  return new Set(Object.keys(config.mcp_servers));
}

function isExplicitDisableOverride(config: JsonObject, name: string): boolean {
  const enabledKey = `${MCP_SERVER_PREFIX}${name}.enabled`;
  if (Object.hasOwn(config, enabledKey)) return config[enabledKey] === false;
  const table = config[`${MCP_SERVER_PREFIX}${name}`];
  return isObject(table) && table.enabled === false;
}

function isDesktopEphemeralMcpDisableRequest(params: JsonObject, config: JsonObject): boolean {
  if (params.ephemeral !== true) return false;
  if (params.threadSource === "thread_title") return true;
  if (params.threadSource === "user") return false;
  if (
    params.threadSource !== undefined &&
    params.threadSource !== null &&
    typeof params.threadSource !== "string"
  )
    return false;
  return config["features.plugins"] === false;
}

/**
 * Flatten pure MCP disable tables on ephemeral Desktop helper `thread/start` requests
 * (`threadSource === "thread_title"`, or non-`"user"` ephemeral requests with
 * `"features.plugins": false` such as provider connection tests).
 * Servers present in base/session config use dotted `.enabled = false` to avoid colliding with
 * `config.toml` HTTP `url` entries or wiping startup `-c` transports; servers absent from
 * `configuredServers` (such as plugin-injected MCP servers when plugins are disabled) use a
 * disabled stdio placeholder so native config validation accepts them.
 */
export function normalizeDesktopTitleMcp(
  method: string,
  params: JsonValue | undefined,
  configuredServers?: ReadonlySet<string>,
): JsonObject | undefined {
  if (
    method !== "thread/start" ||
    !isObject(params) ||
    !isObject(params.config) ||
    !isObject(params.config.mcp_servers) ||
    !isDesktopEphemeralMcpDisableRequest(params, params.config)
  )
    return undefined;

  const servers = params.config.mcp_servers;
  const entries = Object.entries(servers);
  if (entries.length === 0) return undefined;

  const alreadyDisabled = new Set<string>();
  for (const key of Object.keys(params.config)) {
    if (!key.startsWith(MCP_SERVER_PREFIX)) continue;
    const name = key.slice(MCP_SERVER_PREFIX.length).split(".", 1)[0] ?? "";
    if (!name) return undefined;
    if (!Object.hasOwn(servers, name)) continue;
    if (!isExplicitDisableOverride(params.config, name)) return undefined;
    alreadyDisabled.add(name);
  }

  const config = { ...params.config };
  delete config.mcp_servers;
  for (const [name, entry] of entries) {
    const key = mcpDisableKey(name);
    if (!key || !isObject(entry) || entry.enabled !== false || Object.keys(entry).length !== 1)
      return undefined;
    if (alreadyDisabled.has(name)) continue;
    if (configuredServers && !configuredServers.has(name)) {
      config[`${MCP_SERVER_PREFIX}${name}`] = { enabled: false, command: "" };
    } else {
      config[key] = false;
    }
  }
  return { ...params, config };
}
