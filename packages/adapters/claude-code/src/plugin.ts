import { statSync } from "node:fs";

import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { BrokeredHarnessAdapter } from "@codexhost/harness-broker";

import { ClaudeCodeAdapter, claudeCommandCatalog } from "./claude-code-adapter.js";
import { ClaudeCodeExecutableError, resolveClaudeCodeExecutable } from "./command.js";
import { createClaudeInstallation } from "./installation.js";

import { createHarnessInstaller } from "@codexhost/harness-discovery";
import { withUserShellEnvironment } from "./user-shell-environment.js";

export const CLAUDE_CODE_COMMAND_ENV = "CODEXHOST_CLAUDE_COMMAND";

function usesDesktopBroker(context: HarnessPluginContext): boolean {
  if (context.platform !== "darwin") return false;
  if (context.managedRemoteHost) return true;
  const env = context.environment;
  const sshSharedHost =
    env.CODEXHOST_UPDATE_SERVICE === "1" &&
    Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  if (!sshSharedHost) return false;
  if (context.brokerDescriptorPath) return true;
  const uid = process.getuid?.();
  return (
    uid !== undefined &&
    uid !== 0 &&
    statSync("/dev/console", { throwIfNoEntry: false })?.uid === uid
  );
}

export async function createHarnessAdapter(context: HarnessPluginContext): Promise<HarnessAdapter> {
  const environment = await withUserShellEnvironment({ ...context.environment });
  if (usesDesktopBroker({ ...context, environment })) {
    return new BrokeredHarnessAdapter({
      auth: true,
      sessionImport: true,
      forwardDelegationEnvironment: true,
      commandCatalog: claudeCommandCatalog,
      liveCommandCatalog: true,
      supportsAdditionalDirectories: true,
      environment,
      prepareMissingLaunchAgent: true,
      isInstalled: () => {
        try {
          resolveClaudeCodeExecutable({
            ...(environment[CLAUDE_CODE_COMMAND_ENV]
              ? { command: environment[CLAUDE_CODE_COMMAND_ENV] }
              : {}),
            environment,
          });
          return true;
        } catch (error) {
          return !(error instanceof ClaudeCodeExecutableError);
        }
      },
      ...(context.brokerDescriptorPath ? { descriptorPath: context.brokerDescriptorPath } : {}),
    });
  }
  return Object.assign(
    new ClaudeCodeAdapter({
      ...(environment[CLAUDE_CODE_COMMAND_ENV]
        ? { command: environment[CLAUDE_CODE_COMMAND_ENV] }
        : {}),
      environment,
      ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
    }),
    {
      installation: createClaudeInstallation(environment, environment[CLAUDE_CODE_COMMAND_ENV]),
      install: createHarnessInstaller(environment, {
        posix: "https://claude.ai/install.sh",
        windows: "https://claude.ai/install.ps1",
      }),
    },
  );
}

export async function warmup(adapter: Pick<HarnessAdapter, "inspect">): Promise<void> {
  // A brokered adapter starts its Aqua broker on demand; prefetching at Host startup
  // would start (and keep resident) a broker no request needed.
  if (adapter instanceof BrokeredHarnessAdapter) return;
  try {
    await adapter.inspect();
  } catch {
    /* Optional prefetch cannot fail Host startup. */
  }
}
