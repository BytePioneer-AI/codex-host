import {
  commandInvocation,
  resolveHarnessExecutable,
  type CommandInvocation,
  type HarnessDiscoveryDependencies,
} from "@codexhost/harness-discovery";
import { GenericAcpError } from "./generic-acp-errors.js";
import type { GenericAcpMcpServerConfig } from "./generic-acp-mcp.js";

/** Instance configuration for a generic stdio ACP CLI. Matches W1 `customAcpInstanceConfigSchema`. */
export interface GenericAcpConfig {
  readonly id: string;
  readonly name?: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly authMethodId?: string;
  /** Explicitly authorized instance-scoped MCP servers passed to `session/new`. Defaults to `[]`. */
  readonly mcpServers?: readonly GenericAcpMcpServerConfig[];
  /** Additional workspace directories authorized for client FS/terminal access and session creation. */
  readonly additionalDirectories?: readonly string[];
  /** Enables workspace-jailed client `fs/read_text_file` & `fs/write_text_file`. Defaults to `true`. */
  readonly enableClientFs?: boolean;
  /** Enables workspace-jailed client `terminal/*` methods. Defaults to `true`. */
  readonly enableClientTerminal?: boolean;
}

const HOST_PRIVATE_ENV_PREFIX = /^CODEXHOST_/iu;

/**
 * Copies standard process environment variables while stripping Host-private
 * `CODEXHOST_*` control and credential variables, then overlays explicit
 * instance environment bindings (case-insensitively on Windows so `PATH`/`Path`
 * do not duplicate).
 */
export function sanitizeGenericAcpEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  overrides?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  const caseInsensitive = platform === "win32";
  const keyLookup = caseInsensitive ? new Map<string, string>() : undefined;
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || HOST_PRIVATE_ENV_PREFIX.test(key)) continue;
    if (keyLookup) {
      const lower = key.toLowerCase();
      const existing = keyLookup.get(lower);
      if (existing !== undefined && existing !== key) {
        delete sanitized[existing];
      }
      keyLookup.set(lower, key);
    }
    sanitized[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (keyLookup) {
        const lower = key.toLowerCase();
        const existing = keyLookup.get(lower);
        if (value === undefined) {
          if (existing !== undefined) {
            delete sanitized[existing];
            keyLookup.delete(lower);
          }
        } else {
          if (existing !== undefined && existing !== key) {
            delete sanitized[existing];
          }
          keyLookup.set(lower, key);
          sanitized[key] = value;
        }
      } else if (value === undefined) {
        delete sanitized[key];
      } else {
        sanitized[key] = value;
      }
    }
  }
  return sanitized;
}

export interface ResolveGenericAcpInvocationOptions {
  environment: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dependencies?: HarnessDiscoveryDependencies;
}

/**
 * Resolves the configured executable (PATH lookup or absolute path) and wraps it
 * into an argv-separated `CommandInvocation` without shell interpolation.
 */
export function resolveGenericAcpInvocation(
  config: Pick<GenericAcpConfig, "id" | "command" | "args">,
  options: ResolveGenericAcpInvocationOptions,
): CommandInvocation {
  const command = config.command.trim();
  if (!command) {
    throw new GenericAcpError("notInstalled", `ACP command for "${config.id}" is not configured`);
  }
  const platform = options.platform ?? process.platform;
  const resolved = resolveHarnessExecutable(
    { id: config.id, command },
    { command, environment: options.environment, platform },
    options.dependencies,
  );
  if (!resolved) {
    throw new GenericAcpError(
      "notInstalled",
      `ACP executable "${command}" for "${config.id}" was not found or is not executable`,
    );
  }
  return commandInvocation(resolved.executable, config.args ?? [], options.environment, platform);
}
