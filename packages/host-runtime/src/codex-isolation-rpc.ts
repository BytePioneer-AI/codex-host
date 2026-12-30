import {
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
  codexIsolationGetParamsSchema,
  codexIsolationSetParamsSchema,
  jsonValueSchema,
} from "@codexhost/shared-contracts";
import type { JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import {
  CodexIsolationConfigError,
  readCodexIsolationState,
  resolveCodexHome,
  setCodexIsolationState,
  type CodexHomeResolution,
} from "./codex-isolation.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";

export interface CodexIsolationRpcHost {
  readonly environment: NodeJS.ProcessEnv;
  readonly codexHomeResolution?: CodexHomeResolution | undefined;
  diagnose(error: unknown): void;
  writeJson(message: JsonValue): Promise<void>;
  dispatchReply(request: JsonRpcRequest, task: () => Promise<void>): void;
}

export function codexIsolationAllowedOpenDirs(
  resolution?: CodexHomeResolution,
): readonly string[] | undefined {
  return resolution
    ? [resolution.effectiveHome, resolution.defaultHome, resolution.isolatedHome]
    : undefined;
}

export function handleCodexIsolationRpc(
  host: CodexIsolationRpcHost,
  request: JsonRpcRequest,
): true {
  host.dispatchReply(request, async () => {
    if (host.environment.CODEXHOST_REMOTE_SSH_MANAGED === "1") {
      await host.writeJson(
        rpcError(
          request,
          -32078,
          "Codex data isolation settings are only available on the local Host.",
        ),
      );
      return;
    }
    const dataDir = codexhostDataDirectory(host.environment);
    try {
      const resolution =
        host.codexHomeResolution ??
        (await resolveCodexHome({
          dataDirectory: dataDir,
          environment: host.environment,
        }));
      let result: unknown;
      if (request.method === CODEX_ISOLATION_GET_METHOD) {
        const parsed = codexIsolationGetParamsSchema.safeParse(request.params ?? {});
        if (!parsed.success) {
          await host.writeJson(
            rpcError(request, -32602, "Invalid Codex isolation settings get params"),
          );
          return;
        }
        result = await readCodexIsolationState(resolution, dataDir);
      } else if (request.method === CODEX_ISOLATION_SET_METHOD) {
        const parsed = codexIsolationSetParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          await host.writeJson(
            rpcError(request, -32602, "Invalid Codex isolation settings params"),
          );
          return;
        }
        result = await setCodexIsolationState(resolution, dataDir, parsed.data.enabled);
      }
      await host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
    } catch (error) {
      if (error instanceof CodexIsolationConfigError) {
        const code =
          error.code === "INVALID_ISOLATED_HOME"
            ? -32602
            : error.code === "OVERRIDDEN"
              ? -32078
              : error.code === "CONFIG_CORRUPT"
                ? -32009
                : -32000;
        await host.writeJson(rpcError(request, code, error.message));
        return;
      }
      host.diagnose(error);
      await host.writeJson(rpcError(request, -32000, errorMessage(error)));
    }
  });
  return true;
}
