import { z } from "zod";

import { HARNESS_PLUGIN_LIMIT, harnessPluginIdSchema } from "./harness-plugins.js";
import { rejectExplicitUndefined } from "./json-value.js";

export const GENERIC_ACP_FACTORY_ID = "generic-acp" as const;
export const CUSTOM_ACP_ID_PREFIX = "acp." as const;

const CUSTOM_ACP_COMMAND_MAX_LENGTH = 1024;
const CUSTOM_ACP_ARG_MAX_LENGTH = 4096;
const CUSTOM_ACP_ARGS_MAX_COUNT = 64;
const CUSTOM_ACP_ENV_VALUE_MAX_LENGTH = 8192;
const CUSTOM_ACP_ENV_MAX_KEYS = 64;
const CUSTOM_ACP_MCP_SERVERS_MAX_COUNT = 32;
const CUSTOM_ACP_MCP_NAME_MAX_LENGTH = 128;
const CUSTOM_ACP_MCP_URL_MAX_LENGTH = 2048;
const CUSTOM_ACP_MCP_HEADERS_MAX_COUNT = 32;
const CUSTOM_ACP_MCP_HEADER_NAME_MAX_LENGTH = 128;
const CUSTOM_ACP_MCP_HEADER_VALUE_MAX_LENGTH = 4096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const HTTP_HEADER_VALUE_FORBIDDEN_PATTERN = /[\r\n\u0000]/u;
export const CUSTOM_ACP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const FORBIDDEN_CUSTOM_ACP_ENV_KEYS = new Set([
  "COMSPEC",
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
const FORBIDDEN_CUSTOM_ACP_ENV_PREFIXES = ["LD_", "DYLD_", "CODEXHOST_"] as const;

export function isForbiddenCustomAcpEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_CUSTOM_ACP_ENV_KEYS.has(upper)) return true;
  return FORBIDDEN_CUSTOM_ACP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export const customAcpHarnessIdSchema = harnessPluginIdSchema.refine(
  (id) => id.startsWith(CUSTOM_ACP_ID_PREFIX),
  `Custom ACP Harness ID must start with "${CUSTOM_ACP_ID_PREFIX}"`,
);
export type CustomAcpHarnessId = z.infer<typeof customAcpHarnessIdSchema>;

const customAcpCommandSchema = z
  .string()
  .min(1)
  .max(CUSTOM_ACP_COMMAND_MAX_LENGTH)
  .refine(
    (value) => value.trim().length > 0 && !value.includes("\u0000"),
    "Command must be non-empty and must not contain NUL bytes",
  );

const customAcpArgSchema = z
  .string()
  .max(CUSTOM_ACP_ARG_MAX_LENGTH)
  .refine((value) => !value.includes("\u0000"), "Arguments must not contain NUL bytes");

const customAcpEnvKeySchema = z
  .string()
  .regex(CUSTOM_ACP_ENV_KEY_PATTERN, "Environment variable names must be valid identifiers")
  .refine(
    (key) => !isForbiddenCustomAcpEnvKey(key),
    "Environment variable name is reserved or forbidden",
  );

const customAcpEnvValueSchema = z
  .string()
  .max(CUSTOM_ACP_ENV_VALUE_MAX_LENGTH)
  .refine(
    (value) => !value.includes("\u0000"),
    "Environment variable values must not contain NUL bytes",
  );

function isPlainEnvObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

const customAcpEnvSchema: z.ZodType<Record<string, string>> = z
  .custom<Record<string, string>>(
    (value): value is Record<string, string> => isPlainEnvObject(value),
    "Environment must be a plain object without reserved keys",
  )
  .pipe(
    z
      .record(customAcpEnvKeySchema, customAcpEnvValueSchema)
      .refine(
        (env) => Object.keys(env).length <= CUSTOM_ACP_ENV_MAX_KEYS,
        `Environment cannot define more than ${CUSTOM_ACP_ENV_MAX_KEYS} variables`,
      ),
  );

const customAcpMcpNameSchema = z
  .string()
  .refine(
    (value) => !CONTROL_CHAR_PATTERN.test(value),
    "MCP server name must not contain control characters",
  )
  .transform((value) => value.trim())
  .refine(
    (value) => value.length >= 1 && value.length <= CUSTOM_ACP_MCP_NAME_MAX_LENGTH,
    `MCP server name must be 1 to ${CUSTOM_ACP_MCP_NAME_MAX_LENGTH} characters`,
  );

const customAcpMcpHttpUrlSchema = z
  .string()
  .min(1)
  .max(CUSTOM_ACP_MCP_URL_MAX_LENGTH)
  .refine(
    (value) => !CONTROL_CHAR_PATTERN.test(value),
    "MCP server URL must not contain control characters",
  )
  .refine((value) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0 &&
      parsed.username === "" &&
      parsed.password === ""
    );
  }, "MCP server URL must be a credential-free HTTP or HTTPS URL");

const customAcpMcpHeaderNameSchema = z
  .string()
  .min(1)
  .max(CUSTOM_ACP_MCP_HEADER_NAME_MAX_LENGTH)
  .regex(HTTP_HEADER_NAME_PATTERN, "MCP HTTP header name is invalid");

const customAcpMcpHeaderValueSchema = z
  .string()
  .max(CUSTOM_ACP_MCP_HEADER_VALUE_MAX_LENGTH)
  .refine(
    (value) => !HTTP_HEADER_VALUE_FORBIDDEN_PATTERN.test(value),
    "MCP HTTP header value must not contain CR, LF, or NUL",
  );

const customAcpMcpHeadersSchema: z.ZodType<Record<string, string>> = z
  .custom<Record<string, string>>(
    (value): value is Record<string, string> => isPlainEnvObject(value),
    "MCP HTTP headers must be a plain object without reserved keys",
  )
  .pipe(
    z
      .record(customAcpMcpHeaderNameSchema, customAcpMcpHeaderValueSchema)
      .refine(
        (headers) => Object.keys(headers).length <= CUSTOM_ACP_MCP_HEADERS_MAX_COUNT,
        `MCP HTTP headers cannot define more than ${CUSTOM_ACP_MCP_HEADERS_MAX_COUNT} entries`,
      ),
  );

export const customAcpMcpStdioServerSchema = z
  .object({
    type: z.literal("stdio").optional(),
    name: customAcpMcpNameSchema,
    command: customAcpCommandSchema,
    args: z.array(customAcpArgSchema).max(CUSTOM_ACP_ARGS_MAX_COUNT).optional(),
    env: customAcpEnvSchema.optional(),
  })
  .strict()
  .superRefine(rejectExplicitUndefined(["type", "args", "env"]));
export type CustomAcpMcpStdioServerConfig = z.infer<typeof customAcpMcpStdioServerSchema>;

export const customAcpMcpHttpServerSchema = z
  .object({
    type: z.enum(["http", "sse"]),
    name: customAcpMcpNameSchema,
    url: customAcpMcpHttpUrlSchema,
    headers: customAcpMcpHeadersSchema.optional(),
  })
  .strict()
  .superRefine(rejectExplicitUndefined(["headers"]));
export type CustomAcpMcpHttpServerConfig = z.infer<typeof customAcpMcpHttpServerSchema>;

export const customAcpMcpServerSchema = z.union([
  customAcpMcpHttpServerSchema,
  customAcpMcpStdioServerSchema,
]);
export type CustomAcpMcpServerConfig = z.infer<typeof customAcpMcpServerSchema>;

export const customAcpMcpServersSchema = z
  .array(customAcpMcpServerSchema)
  .max(CUSTOM_ACP_MCP_SERVERS_MAX_COUNT)
  .superRefine((servers, ctx) => {
    const seen = new Set<string>();
    for (const [index, server] of servers.entries()) {
      if (seen.has(server.name)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "name"],
          message: `Duplicate MCP server name "${server.name}"`,
        });
      } else {
        seen.add(server.name);
      }
    }
  });

const customAcpInstanceConfigShape = {
  id: customAcpHarnessIdSchema,
  name: z.string().trim().min(1).max(128),
  command: customAcpCommandSchema,
  args: z.array(customAcpArgSchema).max(CUSTOM_ACP_ARGS_MAX_COUNT).default([]),
  env: customAcpEnvSchema.optional(),
  authMethodId: z.string().trim().min(1).max(128).optional(),
  mcpServers: customAcpMcpServersSchema.optional(),
};

/** Runtime instance configuration passed from the Host loader to the generic-acp factory. */
export const customAcpInstanceConfigSchema = z
  .object(customAcpInstanceConfigShape)
  .strict()
  .superRefine(rejectExplicitUndefined(["env", "authMethodId", "mcpServers"]));
export type CustomAcpInstanceConfig = z.infer<typeof customAcpInstanceConfigSchema>;

const FORBIDDEN_CUSTOM_ACP_ENTRY_KEYS = [
  "entry",
  "jsEntry",
  "factory",
  "module",
  "script",
  "plugin",
] as const;

function hasForbiddenCustomAcpEntryKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return FORBIDDEN_CUSTOM_ACP_ENTRY_KEYS.some((key) => Object.hasOwn(value, key));
}

/** Declarative local configuration entry for a generic ACP Harness instance. */
export const customAcpAgentConfigSchema = z
  .object({
    ...customAcpInstanceConfigShape,
    enabled: z.boolean(),
  })
  .strict()
  .superRefine(rejectExplicitUndefined(["env", "authMethodId", "mcpServers"]));
export type CustomAcpAgentConfig = z.infer<typeof customAcpAgentConfigSchema>;
export type CustomAcpAgentConfigInput = z.input<typeof customAcpAgentConfigSchema>;

/** Forward-compatible persisted entry schema for reading `${CODEXHOST_DATA_DIR}/acp-agents.json`. */
const persistedCustomAcpAgentConfigSchema = z
  .unknown()
  .refine(
    (raw) => !hasForbiddenCustomAcpEntryKey(raw),
    "Plugin execution fields are not allowed in custom ACP agent configuration",
  )
  .pipe(
    z
      .object({
        ...customAcpInstanceConfigShape,
        enabled: z.boolean(),
      })
      .superRefine(rejectExplicitUndefined(["env", "authMethodId", "mcpServers"])),
  );

/** Persisted `${CODEXHOST_DATA_DIR}/acp-agents.json` document (forward-compatible for unknown fields). */
export const customAcpAgentsFileSchema = z
  .object({
    version: z.literal(1),
    agents: z.array(persistedCustomAcpAgentConfigSchema).max(HARNESS_PLUGIN_LIMIT),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, agent] of value.agents.entries()) {
      if (seen.has(agent.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["agents", index, "id"],
          message: `Duplicate custom ACP agent ID "${agent.id}"`,
        });
      } else {
        seen.add(agent.id);
      }
    }
  });
export type CustomAcpAgentsFile = z.infer<typeof customAcpAgentsFileSchema>;
export type CustomAcpAgentsFileInput = z.input<typeof customAcpAgentsFileSchema>;
