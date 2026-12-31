import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { commandInvocation } from "@codexhost/harness-discovery";
import { withTimeout } from "./acp-transport.js";
import { isKimiModeId, type KimiModeId } from "./models.js";

export class KimiRollbackError extends Error {
  constructor(
    readonly code: "unsupported" | "sessionBusy" | "nativeFailure",
    message: string,
  ) {
    super(message);
  }
}

export interface KimiNativeRollbackOptions {
  command: string;
  cwd: string;
  environment: NodeJS.ProcessEnv;
  sourceSessionId: string;
  timeoutMs: number;
}

interface KimiApiEnvelope {
  code?: number;
  msg?: string;
  message?: string;
  data?: Record<string, unknown>;
}

function readRollbackConfig(
  raw: Record<string, unknown>,
  fields: {
    thinkingKey: "thinking" | "thinking_level";
    permissionKey: "permission_mode" | "permission";
  },
): { model: string; thinking: string; mode: KimiModeId } {
  const permission = raw[fields.permissionKey];
  const mode = raw.plan_mode === true ? "plan" : permission === "manual" ? "default" : permission;
  const model = raw.model;
  const thinking = raw[fields.thinkingKey];
  if (
    typeof model !== "string" ||
    !model ||
    typeof thinking !== "string" ||
    !thinking ||
    !isKimiModeId(mode)
  ) {
    throw new Error("Kimi did not expose the configuration needed for rollback");
  }
  return { model, thinking, mode };
}

// Start a loopback-only native server for this operation, then release it before
// ACP loads the derived session. Never edit Kimi's wire/state files ourselves.
export async function rollbackKimiNativeSession(options: KimiNativeRollbackOptions): Promise<{
  sessionId: string;
  model: string;
  thinking: string;
  mode: KimiModeId;
}> {
  const invocation = commandInvocation(
    options.command,
    ["web", "--host", "127.0.0.1", "--port", "0", "--no-open"],
    options.environment,
  );
  const child = spawn(invocation.command, invocation.arguments, {
    cwd: options.cwd,
    env: options.environment,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let endpoint: { origin: string; token: string } | undefined;
  let forkId: string | undefined;
  const fetchApi = async (
    route: string,
    body?: object,
  ): Promise<{ status: number; ok: boolean; result: KimiApiEnvelope }> => {
    if (!endpoint) throw new Error("Kimi rollback server is not ready");
    const response = await fetch(`${endpoint.origin}/api/v1/${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    const parsed = (await response.json().catch(() => ({}))) as KimiApiEnvelope;
    return { status: response.status, ok: response.ok, result: parsed };
  };
  const unwrap = (response: {
    status: number;
    ok: boolean;
    result: KimiApiEnvelope;
  }): Record<string, unknown> => {
    const { status, ok, result } = response;
    if (!ok || result.code !== 0) {
      const code =
        result.code === 40901 || result.code === 40931
          ? "sessionBusy"
          : result.code === 40911
            ? "unsupported"
            : "nativeFailure";
      const reason = result.msg ?? result.message ?? "request rejected";
      const message =
        result.code === 40911
          ? "Kimi cannot revise this message: a compaction boundary or missing checkpoint prevents native undo. The original session is unchanged."
          : `Kimi native rollback failed (${result.code ?? status}): ${reason}`;
      throw new KimiRollbackError(code, message);
    }
    return result.data ?? {};
  };
  const request = async (route: string, body?: object): Promise<Record<string, unknown>> =>
    unwrap(await fetchApi(route, body));
  try {
    endpoint = await withTimeout(
      new Promise<{ origin: string; token: string }>((resolve, reject) => {
        let output = "";
        const onData = (chunk: Buffer) => {
          output = stripVTControlCharacters(output + chunk.toString()).slice(-16_384);
          const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)\/?#token=([^\s]+)/);
          if (match?.[1] && match[2])
            resolve({ origin: `http://127.0.0.1:${match[1]}`, token: match[2] });
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.once("error", reject);
        child.once("close", (code) => reject(new Error(`Kimi rollback server exited (${code})`)));
      }),
      options.timeoutMs,
      "Kimi rollback server startup",
    );
    const fork = await request(`sessions/${encodeURIComponent(options.sourceSessionId)}:fork`, {});
    if (typeof fork.id !== "string" || !fork.id || fork.id === options.sourceSessionId)
      throw new Error("Kimi did not return an independent rollback session");
    forkId = fork.id;
    const encodedForkId = encodeURIComponent(forkId);

    // Kimi KAP 1.0 (CLI 2.11+) exposes agent settings via POST /profile and requires turn_id on :undo.
    // Older Kimi CLI versions return HTTP 404 on /profile and use GET /status + :undo { count: 1 }.
    const profileResponse = await fetchApi(`sessions/${encodedForkId}/profile`, {
      agent_config: {},
    });
    let config: { model: string; thinking: string; mode: KimiModeId };
    if (profileResponse.status === 404 && profileResponse.result.code === undefined) {
      const status = await request(`sessions/${encodedForkId}/status`);
      config = readRollbackConfig(status, {
        thinkingKey: "thinking_level",
        permissionKey: "permission",
      });
      await request(`sessions/${encodedForkId}:undo`, { count: 1 });
    } else {
      const profile = unwrap(profileResponse);
      const agent =
        typeof profile.agent === "object" && profile.agent !== null
          ? (profile.agent as Record<string, unknown>)
          : {};
      config = readRollbackConfig(agent, {
        thinkingKey: "thinking",
        permissionKey: "permission_mode",
      });
      const turnsData = await request(`sessions/${encodedForkId}/agents/main/turns?page_size=1`);
      const turns = Array.isArray(turnsData.turns) ? turnsData.turns : [];
      const lastTurn = turns.at(-1);
      const lastTurnId =
        typeof lastTurn === "object" &&
        lastTurn !== null &&
        typeof (lastTurn as Record<string, unknown>).turn_id === "string"
          ? ((lastTurn as Record<string, unknown>).turn_id as string)
          : undefined;
      if (!lastTurnId) {
        throw new KimiRollbackError(
          "nativeFailure",
          "Kimi did not expose the last turn needed for rollback",
        );
      }
      await request(`sessions/${encodedForkId}:undo`, { turn_id: lastTurnId });
    }
    return { sessionId: forkId, ...config };
  } catch (error) {
    if (forkId) {
      try {
        await request(`sessions/${encodeURIComponent(forkId)}:archive`, {});
      } catch {
        throw new KimiRollbackError(
          "nativeFailure",
          `${error instanceof Error ? error.message : String(error)}; could not archive derived session ${forkId}`,
        );
      }
    }
    throw error;
  } finally {
    if (endpoint && child.exitCode === null) {
      await request("shutdown", {}).catch(() => undefined);
      await withTimeout(exited, 2_000, "Kimi rollback server shutdown").catch(() => undefined);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await withTimeout(exited, 2_000, "Kimi rollback server exit");
    }
  }
}
