/** Web command routing; Host owns catalog filtering, admission and execution. */
import {
  harnessCommandCatalogSchema,
  threadCommandExecuteResultSchema,
  type HarnessCommandCatalog,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { RpcError } from "./transport.ts";

export const permissionCommand = {
  definitionId: "@deepseek-ai/dsh-permission-presets",
  name: "permission",
  description: "Select a native permission mode",
  input: { hint: "<mode>" },
};

export const codexPlanCommand = {
  definitionId: "@deepseek-ai/dsh-plan-mode",
  name: "plan",
  description: "Enter or leave native Codex Plan Mode",
};

export function requireDirectCommand(catalog: HarnessCommandCatalog, commandId: string) {
  const command = catalog.commands.find((item) => item.id === commandId);
  if (
    !command ||
    (command.argumentMode !== "none" &&
      command.invocation !== "/compact" &&
      command.invocation !== "/compress")
  )
    throw new RpcError("command/unavailable", "Select an available direct command again.");
  return command;
}

export class ChHarnessCommands {
  private readonly pending = new Set<string>();
  constructor(
    private readonly host: ChHostClient,
    private readonly resolve: (sessionId: string) => Promise<ChThread>,
  ) {}
  private async inspectThread(threadId: string): Promise<HarnessCommandCatalog> {
    return harnessCommandCatalogSchema.parse(
      await this.host.request("codexhost/thread/commands/inspect", { threadId }),
    );
  }
  async inspect(sessionId: string): Promise<HarnessCommandCatalog> {
    const thread = await this.resolve(sessionId);
    return this.inspectThread(thread.id);
  }
  /** Draft catalog from its workspace; the Host reads it without creating a Thread. */
  async inspectDraft(harnessId: string, cwd?: string): Promise<HarnessCommandCatalog> {
    return harnessCommandCatalogSchema.parse(
      await this.host.request("codexhost/harness/commands/inspect", {
        harnessId,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }
  async execute(sessionId: string, commandId: string) {
    // Resolve canonical identity before fencing duplicates; Host owns cross-client admission.
    const thread = await this.resolve(sessionId);
    if (this.pending.has(thread.id) || thread.status.type === "active")
      throw new RpcError("session/busy", "The Thread is busy. Direct commands cannot be queued.");
    this.pending.add(thread.id);
    try {
      const command = requireDirectCommand(await this.inspectThread(thread.id), commandId);
      return threadCommandExecuteResultSchema.parse(
        await this.host.request("codexhost/thread/command/execute", {
          threadId: thread.id,
          commandId: command.id,
        }),
      );
    } finally {
      this.pending.delete(thread.id);
    }
  }
}
