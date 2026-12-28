/** Connection-page controls for the supervised Web process. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { WebBackgroundState } from "@codexhost/shared-contracts";
import type { AccessTokenStore } from "./access-tokens.ts";
import { managedAccessTokens } from "./access-token-rpc.ts";
import { LOCAL_CREDENTIAL } from "./auth.ts";
import {
  publicAccessUrl,
  readServiceOptions,
  saveServiceOptions,
  SETTINGS_CHANGED_EXIT_CODE,
} from "./background-service.ts";
import type { DataDir } from "./store.ts";
import { RpcError, type RpcContext, type RpcRegistry } from "./transport.ts";

const exec = promisify(execFile);

/** Moves npm's entrypoint out of process.env so Web terminals do not inherit it. */
export function takeNpmEntrypoint(): NodeJS.ProcessEnv {
  const entrypoint: NodeJS.ProcessEnv = {};
  for (const key of [
    "CODEXHOST_NPM_NODE_PATH",
    "CODEXHOST_NPM_CLI_PATH",
    "CODEXHOST_NPM_LAUNCHER_PATH",
    "CODEXHOST_NPM_PACKAGE_ROOT",
  ]) {
    entrypoint[key] = process.env[key];
    Reflect.deleteProperty(process.env, key);
  }
  return entrypoint;
}

async function autostart(
  launcher: string,
  action: "on" | "off" | "status",
  entrypoint: NodeJS.ProcessEnv = {},
): Promise<string> {
  try {
    const env = { ...process.env, ...entrypoint };
    return (await exec(launcher, ["autostart", action], { env })).stdout.trim();
  } catch (error) {
    // The Launcher contract reports on/off failures on stderr with a nonzero exit code.
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim() || failure.message);
  }
}

export async function autostartState(launcher: string): Promise<WebBackgroundState["autostart"]> {
  const status = await autostart(launcher, "status");
  if (status === "on" || status === "off") return { status };
  if (status.startsWith("invalid ")) return { status: "invalid", reason: status.slice(8) };
  throw new Error(`Invalid autostart status: ${status}`);
}

export type LanHostSwitchOutcome =
  | { readonly status: "applied"; readonly afterResponse?: () => void }
  | { readonly status: "restart-required" }
  | { readonly status: "rolled-back"; readonly message: string }
  | { readonly status: "failed"; readonly message: string };

export function registerBackgroundControls(
  rpc: RpcRegistry,
  tokens: AccessTokenStore | undefined,
  options: {
    background: boolean;
    data: DataDir;
    launcher: string;
    npmEntrypoint: NodeJS.ProcessEnv;
    shutdown(exitCode: number): Promise<void>;
    currentLanHost?: () => string | undefined;
    switchLanHost?(host: string): Promise<LanHostSwitchOutcome>;
  },
): void {
  let lanSwitchQueue: Promise<unknown> = Promise.resolve();
  let restartPending = false;
  const scheduleRestart = (context: RpcContext): void => {
    if (!context.afterResponse) return;
    restartPending = true;
    context.afterResponse(() => {
      void options.shutdown(SETTINGS_CHANGED_EXIT_CODE);
    });
  };
  const enqueueLanSwitch = <T>(task: () => Promise<T>): Promise<T> => {
    const run = lanSwitchQueue.then(task);
    lanSwitchQueue = run.catch(() => undefined);
    return run;
  };
  const enabled = z.object({ enabled: z.boolean() }).strict();
  const publicUrlInput = z
    .object({
      publicUrl: z.string().optional(),
      trustedProxies: z.string().optional(),
    })
    .strict();
  const requireBackground = () => {
    if (!options.background)
      throw new RpcError("web/background-required", "Web is not running in background mode", {});
  };
  const requireLocalDirect = (context: RpcContext) => {
    if (context.auth?.credential !== LOCAL_CREDENTIAL || !context.auth.local || context.relay)
      throw new RpcError(
        "auth/local-required",
        "Public URL settings require direct local access",
        {},
      );
  };
  rpc.register("codexhost/lanSet", (args, context) => {
    managedAccessTokens(tokens);
    requireBackground();
    const input = enabled.parse(args);
    return enqueueLanSwitch(async () => {
      const targetHost = input.enabled ? "0.0.0.0" : "127.0.0.1";
      const liveHost = options.currentLanHost?.();
      const previousHost = liveHost ?? readServiceOptions(options.data).host;
      const changed = saveServiceOptions(options.data, { host: targetHost });
      if (!changed && (restartPending || liveHost === undefined || liveHost === targetHost)) {
        return { changed: false, restarting: restartPending };
      }
      if (options.switchLanHost === undefined) {
        scheduleRestart(context);
        return { changed: true, restarting: true };
      }
      const outcome = await options.switchLanHost(targetHost);
      if (outcome.status === "applied") {
        if (outcome.afterResponse) {
          if (context.afterResponse) context.afterResponse(outcome.afterResponse);
          else outcome.afterResponse();
        }
        return { changed: true, restarting: restartPending };
      }
      if (outcome.status === "restart-required") {
        scheduleRestart(context);
        return { changed: true, restarting: true };
      }
      let revertErrorMessage: string | undefined;
      try {
        saveServiceOptions(options.data, { host: previousHost });
      } catch (revertError) {
        revertErrorMessage =
          revertError instanceof Error ? revertError.message : String(revertError);
      }
      if (outcome.status === "failed") {
        scheduleRestart(context);
        const recoveryNote =
          revertErrorMessage === undefined
            ? `Configuration was reverted to ${previousHost} and Web is restarting to restore the listener.`
            : `Failed to revert service.json (${revertErrorMessage}); Web is restarting to attempt recovery.`;
        throw new RpcError("web/lan-bind-failed", `${outcome.message}. ${recoveryNote}`, {});
      }
      const message =
        revertErrorMessage === undefined
          ? outcome.message
          : `${outcome.message}; also failed to revert service.json: ${revertErrorMessage}`;
      throw new RpcError("web/lan-bind-failed", message, {});
    });
  });
  rpc.register("codexhost/publicUrlGet", (_args, context) => {
    requireLocalDirect(context);
    managedAccessTokens(tokens);
    requireBackground();
    const saved = readServiceOptions(options.data);
    return {
      ...(saved.publicUrl === undefined ? {} : { publicUrl: publicAccessUrl(saved.publicUrl) }),
      ...(saved.trustedProxies === undefined ? {} : { trustedProxies: saved.trustedProxies }),
    };
  });
  rpc.register("codexhost/publicUrlSet", (args, context) => {
    requireLocalDirect(context);
    managedAccessTokens(tokens);
    requireBackground();
    const parsed = publicUrlInput.safeParse(args);
    if (!parsed.success)
      throw new RpcError("web/invalid-public-url", z.prettifyError(parsed.error), {});
    const input = parsed.data;
    let changed: boolean;
    try {
      changed = saveServiceOptions(options.data, {
        ...(input.publicUrl === undefined ? {} : { "public-url": input.publicUrl }),
        ...(input.trustedProxies === undefined ? {} : { "trusted-proxy": input.trustedProxies }),
      });
    } catch (error) {
      throw new RpcError(
        "web/invalid-public-url",
        error instanceof Error ? error.message : String(error),
        {},
      );
    }
    if (changed) scheduleRestart(context);
    const saved = readServiceOptions(options.data);
    return {
      changed,
      ...(saved.publicUrl === undefined ? {} : { publicUrl: publicAccessUrl(saved.publicUrl) }),
      ...(saved.trustedProxies === undefined ? {} : { trustedProxies: saved.trustedProxies }),
    };
  });
  rpc.register("codexhost/autostartSet", async (args) => {
    managedAccessTokens(tokens);
    requireBackground();
    const input = enabled.parse(args);
    await autostart(options.launcher, input.enabled ? "on" : "off", options.npmEntrypoint);
    return autostartState(options.launcher);
  });
}
