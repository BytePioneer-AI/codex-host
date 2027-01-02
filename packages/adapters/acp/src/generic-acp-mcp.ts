import type { EnvVariable, HttpHeader, McpServer } from "@agentclientprotocol/sdk";
import { GenericAcpError } from "./generic-acp-errors.js";

const MCP_SERVERS_MAX_COUNT = 32;
const MCP_NAME_MAX_LENGTH = 128;
const MCP_COMMAND_MAX_LENGTH = 1024;
const MCP_ARG_MAX_LENGTH = 4096;
const MCP_ARGS_MAX_COUNT = 64;
const MCP_ENV_MAX_KEYS = 64;
const MCP_ENV_VALUE_MAX_LENGTH = 8192;
const MCP_URL_MAX_LENGTH = 2048;
const MCP_HEADERS_MAX_COUNT = 32;
const MCP_HEADER_NAME_MAX_LENGTH = 128;
const MCP_HEADER_VALUE_MAX_LENGTH = 4096;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const HEADER_VALUE_FORBIDDEN_PATTERN = /[\r\n\u0000]/u;

const FORBIDDEN_MCP_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "BASH_ENV",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
  "__PROTO__",
  "CONSTRUCTOR",
  "PROTOTYPE",
]);
const FORBIDDEN_MCP_ENV_PREFIXES = ["LD_", "DYLD_", "CODEXHOST_"] as const;

const ALLOWED_STDIO_KEYS = new Set(["type", "name", "command", "args", "env"]);
const ALLOWED_HTTP_KEYS = new Set(["type", "name", "url", "headers"]);

export interface GenericAcpMcpStdioServerConfig {
  readonly type?: "stdio";
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface GenericAcpMcpHttpServerConfig {
  readonly type: "http" | "sse";
  readonly name: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Instance-scoped, explicitly authorized MCP server configuration for Generic ACP.
 * Supports restricted stdio processes and credential-free HTTP/SSE endpoints.
 */
export type GenericAcpMcpServerConfig =
  GenericAcpMcpStdioServerConfig | GenericAcpMcpHttpServerConfig;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

function isForbiddenEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_MCP_ENV_KEYS.has(upper)) return true;
  return FORBIDDEN_MCP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new GenericAcpError("invalidRequest", `${label} contains unsupported key "${key}"`);
    }
  }
}

function validateServerName(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new GenericAcpError("invalidRequest", `${label}.name must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MCP_NAME_MAX_LENGTH || CONTROL_CHAR_PATTERN.test(value)) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.name must be a non-empty string without control characters`,
    );
  }
  return trimmed;
}

function validateStdioCommand(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new GenericAcpError("invalidRequest", `${label}.command must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || value.length > MCP_COMMAND_MAX_LENGTH || value.includes("\u0000")) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.command must be non-empty and must not contain NUL bytes`,
    );
  }
  return trimmed;
}

function validateStdioArgs(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new GenericAcpError("invalidRequest", `${label}.args must be an array of strings`);
  }
  if (value.length > MCP_ARGS_MAX_COUNT) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.args cannot contain more than ${MCP_ARGS_MAX_COUNT} items`,
    );
  }
  const args: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (
      typeof entry !== "string" ||
      entry.length > MCP_ARG_MAX_LENGTH ||
      entry.includes("\u0000")
    ) {
      throw new GenericAcpError(
        "invalidRequest",
        `${label}.args[${index}] must be a string without NUL bytes`,
      );
    }
    args.push(entry);
  }
  return args;
}

function validateStdioEnv(
  value: unknown,
  label: string,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.env must be a plain object without reserved keys`,
    );
  }
  const entries = Object.entries(value);
  if (entries.length > MCP_ENV_MAX_KEYS) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.env cannot define more than ${MCP_ENV_MAX_KEYS} variables`,
    );
  }
  const env: Record<string, string> = {};
  for (const [key, entryValue] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new GenericAcpError(
        "invalidRequest",
        `${label}.env key "${key}" must be a valid environment identifier`,
      );
    }
    if (isForbiddenEnvKey(key)) {
      throw new GenericAcpError(
        "invalidRequest",
        `${label}.env key "${key}" is reserved or forbidden`,
      );
    }
    if (
      typeof entryValue !== "string" ||
      entryValue.length > MCP_ENV_VALUE_MAX_LENGTH ||
      entryValue.includes("\u0000")
    ) {
      throw new GenericAcpError(
        "invalidRequest",
        `${label}.env.${key} must be a string without NUL bytes`,
      );
    }
    env[key] = entryValue;
  }
  return env;
}

function validateHttpUrl(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new GenericAcpError("invalidRequest", `${label}.url must be a string`);
  }
  if (!value || value.length > MCP_URL_MAX_LENGTH || CONTROL_CHAR_PATTERN.test(value)) {
    throw new GenericAcpError("invalidRequest", `${label}.url is invalid`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new GenericAcpError("invalidRequest", `${label}.url must be a valid HTTP or HTTPS URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.url protocol "${parsed.protocol}" is not allowed (only http/https)`,
    );
  }
  if (!parsed.hostname) {
    throw new GenericAcpError("invalidRequest", `${label}.url must include a host`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.url must not contain embedded credentials`,
    );
  }
  return value;
}

function validateHttpHeaders(
  value: unknown,
  label: string,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.headers must be a plain object without reserved keys`,
    );
  }
  const entries = Object.entries(value);
  if (entries.length > MCP_HEADERS_MAX_COUNT) {
    throw new GenericAcpError(
      "invalidRequest",
      `${label}.headers cannot define more than ${MCP_HEADERS_MAX_COUNT} headers`,
    );
  }
  const headers: Record<string, string> = {};
  for (const [key, entryValue] of entries) {
    if (!key || key.length > MCP_HEADER_NAME_MAX_LENGTH || !HTTP_HEADER_NAME_PATTERN.test(key)) {
      throw new GenericAcpError("invalidRequest", `${label}.headers key "${key}" is invalid`);
    }
    if (
      typeof entryValue !== "string" ||
      entryValue.length > MCP_HEADER_VALUE_MAX_LENGTH ||
      HEADER_VALUE_FORBIDDEN_PATTERN.test(entryValue)
    ) {
      throw new GenericAcpError(
        "invalidRequest",
        `${label}.headers.${key} must be a string without CR, LF, or NUL`,
      );
    }
    headers[key] = entryValue;
  }
  return headers;
}

function validateSingleMcpServer(raw: unknown, index: number): GenericAcpMcpServerConfig {
  const label = `mcpServers[${index}]`;
  if (!isPlainObject(raw)) {
    throw new GenericAcpError("invalidRequest", `${label} must be a plain object`);
  }
  const type = raw.type;
  if (type === "http" || type === "sse") {
    rejectUnknownKeys(raw, ALLOWED_HTTP_KEYS, label);
    const name = validateServerName(raw.name, label);
    const url = validateHttpUrl(raw.url, label);
    const headers = validateHttpHeaders(raw.headers, label);
    return {
      type,
      name,
      url,
      ...(headers !== undefined ? { headers } : {}),
    };
  }
  if (type === undefined || type === "stdio") {
    rejectUnknownKeys(raw, ALLOWED_STDIO_KEYS, label);
    const name = validateServerName(raw.name, label);
    const command = validateStdioCommand(raw.command, label);
    const args = validateStdioArgs(raw.args, label);
    const env = validateStdioEnv(raw.env, label);
    return {
      ...(type === "stdio" ? { type: "stdio" as const } : {}),
      name,
      command,
      ...(args !== undefined ? { args } : {}),
      ...(env !== undefined ? { env } : {}),
    };
  }
  throw new GenericAcpError(
    "invalidRequest",
    `${label}.type "${String(type)}" is not supported (expected stdio, http, or sse)`,
  );
}

/**
 * Validates explicitly authorized MCP server configurations for a Generic ACP instance.
 * Omitted input resolves to an empty list; invalid entries throw `GenericAcpError("invalidRequest")`.
 */
export function validateGenericAcpMcpServers(raw: unknown): readonly GenericAcpMcpServerConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new GenericAcpError("invalidRequest", "mcpServers must be an array");
  }
  if (raw.length > MCP_SERVERS_MAX_COUNT) {
    throw new GenericAcpError(
      "invalidRequest",
      `mcpServers cannot contain more than ${MCP_SERVERS_MAX_COUNT} servers`,
    );
  }
  const validated: GenericAcpMcpServerConfig[] = [];
  const seenNames = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const server = validateSingleMcpServer(entry, index);
    if (seenNames.has(server.name)) {
      throw new GenericAcpError(
        "invalidRequest",
        `Duplicate MCP server name "${server.name}" in mcpServers`,
      );
    }
    seenNames.add(server.name);
    validated.push(server);
  }
  return validated;
}

function isHttpOrSseMcpServer(
  server: GenericAcpMcpServerConfig,
): server is GenericAcpMcpHttpServerConfig {
  return server.type === "http" || server.type === "sse";
}

/**
 * Validates and converts instance-authorized MCP configs into standard ACP `McpServer[]` payloads
 * suitable for `session/new`.
 */
export function toAcpMcpServers(servers?: readonly GenericAcpMcpServerConfig[]): McpServer[] {
  const validated = validateGenericAcpMcpServers(servers);
  return validated.map((server): McpServer => {
    if (isHttpOrSseMcpServer(server)) {
      const headers: HttpHeader[] = Object.entries(server.headers ?? {}).map(([name, value]) => ({
        name,
        value,
      }));
      return {
        type: server.type,
        name: server.name,
        url: server.url,
        headers,
      };
    }
    const env: EnvVariable[] = Object.entries(server.env ?? {}).map(([name, value]) => ({
      name,
      value,
    }));
    return {
      name: server.name,
      command: server.command,
      args: [...(server.args ?? [])],
      env,
    };
  });
}
