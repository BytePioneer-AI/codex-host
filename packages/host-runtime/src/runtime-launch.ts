import { fileURLToPath } from "node:url";
import { isRemoteUnixListenerInvocation } from "./remote-app-server.js";
import type { HostUpdateCoordinator } from "./update-coordinator.js";

export interface RuntimeLaunch {
  arguments: string[];
  environment: NodeJS.ProcessEnv;
  hostRuntimeUrl?: string;
  updateCoordinator?: HostUpdateCoordinator;
}

/** Only packaged entries have distribution metadata. Source launches use the Launcher path for maintenance. */
export function resolveHostRuntimePaths(
  input: Pick<RuntimeLaunch, "environment" | "hostRuntimeUrl">,
) {
  const packaged = input.hostRuntimeUrl ? fileURLToPath(input.hostRuntimeUrl) : undefined;
  return { packaged, maintenance: packaged ?? input.environment.CODEXHOST_HOST_RUNTIME_PATH };
}

export async function runHostRuntime(input: RuntimeLaunch): Promise<number> {
  const { environment, arguments: args } = input;
  const stockCodexPath = environment.CODEXHOST_STOCK_CODEX_PATH;
  if (!stockCodexPath) throw new Error("CODEXHOST_STOCK_CODEX_PATH is required");
  const paths = resolveHostRuntimePaths(input);
  if (
    paths.maintenance &&
    environment.CODEXHOST_LAUNCHER_EXECUTABLE &&
    environment.CODEXHOST_REMOTE_SSH_MANAGED !== "1" &&
    !isRemoteUnixListenerInvocation(args)
  ) {
    const { runLocalDesktopBridge } = await import("./local-shared-host.js");
    return runLocalDesktopBridge(environment, paths.maintenance, stockCodexPath, args);
  }
  const { runFullHostRuntime } = await import("./run-host-runtime.js");
  return runFullHostRuntime(input, stockCodexPath, paths);
}
