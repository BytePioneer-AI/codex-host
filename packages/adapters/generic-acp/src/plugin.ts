import {
  GenericAcpAdapter,
  GenericAcpError,
  validateGenericAcpMcpServers,
  type AcpExtensionHandler,
  type GenericAcpAdapterOptions,
  type GenericAcpConfig,
  type GenericAcpMcpServerConfig,
} from "@codexhost/adapter-acp";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { customAcpInstanceConfigSchema } from "@codexhost/shared-contracts";

/**
 * Factory plugin construction context. Compatible with `HarnessPluginContext`
 * while allowing unvalidated instance inputs in direct callers and tests.
 */
export interface GenericAcpPluginContext extends Omit<
  HarnessPluginContext,
  "harnessId" | "instanceConfig"
> {
  readonly harnessId?: string;
  readonly instanceConfig?: unknown;
  readonly extensions?: readonly AcpExtensionHandler[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

/**
 * Validates raw generic ACP instance configuration against the shared
 * `customAcpInstanceConfigSchema`, rejecting invalid IDs, commands, unknown
 * keys, or forbidden environment variables.
 */
export function parseGenericAcpInstanceConfig(
  rawConfig: unknown,
  fallbackId?: string,
): GenericAcpConfig {
  if (!isPlainObject(rawConfig)) {
    throw new GenericAcpError(
      "invalidRequest",
      "Generic ACP instanceConfig must be a plain object",
    );
  }

  const rawId = rawConfig.id;
  if (rawId !== undefined && typeof rawId !== "string") {
    throw new GenericAcpError("invalidRequest", "Generic ACP instanceConfig.id must be a string");
  }
  if (rawId !== undefined && fallbackId !== undefined && rawId !== fallbackId) {
    throw new GenericAcpError(
      "invalidRequest",
      `Generic ACP instanceConfig.id ("${rawId}") does not match context harnessId ("${fallbackId}")`,
    );
  }

  let mcpServers: readonly GenericAcpMcpServerConfig[] | undefined;
  let baseRaw: Record<string, unknown> = rawConfig;
  if (Object.hasOwn(rawConfig, "mcpServers")) {
    if (rawConfig.mcpServers === undefined) {
      throw new GenericAcpError(
        "invalidRequest",
        "Generic ACP instanceConfig.mcpServers cannot be explicitly undefined",
      );
    }
    mcpServers = validateGenericAcpMcpServers(rawConfig.mcpServers);
    const { mcpServers: _omitted, ...rest } = rawConfig;
    baseRaw = rest;
  }

  const candidate =
    !Object.hasOwn(baseRaw, "id") && fallbackId !== undefined
      ? { ...baseRaw, id: fallbackId }
      : baseRaw;
  const parsed = customAcpInstanceConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new GenericAcpError(
      "invalidRequest",
      `Invalid Generic ACP instanceConfig (${pathLabel}${issue?.message ?? "validation failed"})`,
    );
  }

  const { id, name, command, args, env, authMethodId } = parsed.data;
  return {
    id,
    name,
    command: command.trim(),
    args,
    ...(env !== undefined ? { env } : {}),
    ...(authMethodId !== undefined ? { authMethodId } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
  };
}

export function createGenericAcpAdapterFromConfig(
  rawConfig: unknown,
  environment?: Readonly<Record<string, string | undefined>>,
  options?: Omit<GenericAcpAdapterOptions, "config" | "environment"> & { fallbackId?: string },
): GenericAcpAdapter {
  const { fallbackId, ...adapterOptions } = options ?? {};
  const config = parseGenericAcpInstanceConfig(rawConfig, fallbackId);
  return new GenericAcpAdapter({
    config,
    ...(environment ? { environment: { ...environment } } : {}),
    ...adapterOptions,
  });
}

export function createHarnessAdapter(context: GenericAcpPluginContext): HarnessAdapter {
  if (context.instanceConfig === undefined) {
    throw new GenericAcpError(
      "invalidRequest",
      "Generic ACP factory plugin requires instanceConfig in plugin context",
    );
  }
  return createGenericAcpAdapterFromConfig(context.instanceConfig, context.environment, {
    ...(context.harnessId !== undefined ? { fallbackId: context.harnessId } : {}),
    ...(context.platform ? { platform: context.platform as NodeJS.Platform } : {}),
    ...(context.extensions ? { extensions: context.extensions } : {}),
    ...(context.openLocalUrl ? { openLocalUrl: context.openLocalUrl } : {}),
  });
}
