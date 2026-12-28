import { z } from "zod";

export const CODEX_ISOLATION_GET_METHOD = "codexhost/storage/codex-isolation/get";
export const CODEX_ISOLATION_SET_METHOD = "codexhost/storage/codex-isolation/set";

export const CODEX_ISOLATION_RPC_METHODS = [
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
] as const;

export type CodexIsolationRpcMethod = (typeof CODEX_ISOLATION_RPC_METHODS)[number];

export function isCodexIsolationRpcMethod(method: string): method is CodexIsolationRpcMethod {
  return (CODEX_ISOLATION_RPC_METHODS as readonly string[]).includes(method);
}

export const codexHomeSourceSchema = z.enum(["cli", "environment", "isolated", "shared"]);
export type CodexHomeSource = z.infer<typeof codexHomeSourceSchema>;

/** Non-sensitive active Codex data scope identifier (`"shared"` or 32-hex SHA-256 prefix). */
export const codexHomeScopeSchema = z.string().regex(/^(?:shared|[0-9a-f]{32})$/u);
export type CodexHomeScope = z.infer<typeof codexHomeScopeSchema>;

export const codexIsolationGetParamsSchema = z.strictObject({});
export type CodexIsolationGetParams = z.infer<typeof codexIsolationGetParamsSchema>;

export const codexIsolationSetParamsSchema = z.strictObject({
  enabled: z.boolean(),
});
export type CodexIsolationSetParams = z.infer<typeof codexIsolationSetParamsSchema>;

export const codexIsolationStateSchema = z.object({
  /** Persisted preference on disk (`<dataDir>/codex-isolation-v1.json`). */
  enabled: z.boolean(),
  /** How the currently running Host resolved its active Codex data directory. */
  source: codexHomeSourceSchema,
  /** Canonical active Codex data directory currently used by the running Host. */
  effectiveHome: z.string().min(1),
  /** Canonical directory the Host will use on the next restart under current launch overrides. */
  targetHome: z.string().min(1),
  /** Dedicated CodexHost isolated directory (`<dataDir>/codex-isolated`). */
  isolatedHome: z.string().min(1),
  /** Official shared default directory (`~/.codex`). */
  defaultHome: z.string().min(1),
  /** Non-sensitive scope identifier for the currently running Host's effective directory. */
  scopeKey: codexHomeScopeSchema,
  /** Whether the effective directory differs from the target directory on next restart. */
  restartRequired: z.boolean(),
  /** Whether an explicit CLI flag or `CODEX_HOME` environment variable overrides the toggle. */
  overridden: z.boolean(),
  /** Whether the currently running Host's canonical directory differs from the shared default. */
  effectiveIsolated: z.boolean(),
});
export type CodexIsolationState = z.infer<typeof codexIsolationStateSchema>;
