import { installRuntimeLog, runtimeLogPath } from "./runtime-log.js";

export async function dispatchRuntime(
  args: string[],
  entryUrl: string,
  packaged: boolean,
): Promise<number> {
  const environment = process.env;
  const rest = args.slice(1);
  switch (args[0]) {
    case "--codexhost-desktop-mcp-server":
      return (await import("./desktop-mcp-bridge.js")).runDesktopMcpServer(rest);
    case "--codexhost-desktop-mcp-client":
      return (await import("./desktop-mcp-client.js")).runDesktopMcpClient(rest);
    case "--codexhost-delegation-cli":
      return (await import("./delegation-cli.js")).runDelegationCli({
        arguments: rest,
        environment,
      });
    case "--codexhost-harness-broker":
      return (await import("./aqua-harness-broker.js")).runClaudeAquaHarnessBroker(
        environment,
        rest[0] ?? "claude-code",
      );
    case "--codexhost-remote":
      return (await import("./remote-host-cli.js")).runRemoteHostCli({
        arguments: rest,
        environment,
      });
    case "--codexhost-remote-control-bridge":
      return (await import("./remote-control-app-server.js")).runRemoteControlAppServerBridge();
  }

  // CLI subcommands report on their own stderr.
  installRuntimeLog({
    filePath: runtimeLogPath(environment, process.pid),
    stream: process.stderr,
    process,
  });
  if (args[0] === "--codexhost-shared-host") {
    return (await import("./shared-host-service.js")).runSharedHostService(
      rest,
      environment,
      entryUrl,
    );
  }
  return (await import("./runtime-launch.js")).runHostRuntime({
    arguments: args,
    environment,
    ...(packaged ? { hostRuntimeUrl: entryUrl } : {}),
  });
}
