/** Web local-project Harness defaults and the project settings RPC. */
import { projectHarnessSelectionSchema } from "@codexhost/shared-contracts";
import type { ChHarnessCatalog } from "./ch-harness-catalog.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";
import type { Workspaces } from "./workspaces.ts";

export function projectHarnessId(workspaces: Workspaces, workspaceId: string): string | undefined {
  const { selection, lastHarnessId } = workspaces.harnessPreference(workspaceId);
  if (selection.mode === "manual") return selection.harnessId;
  return selection.mode === "last" ? lastHarnessId : undefined;
}

export function registerProjectHarnessDefault(
  rpc: RpcRegistry,
  workspaces: Workspaces,
  catalog: ChHarnessCatalog,
): void {
  rpc.register("workspace/defaultHarness", async (args) => {
    const request = requestOf<{ workspaceId?: unknown; selection?: unknown }>(args);
    if (typeof request?.workspaceId !== "string" || !request.workspaceId)
      throw new RpcError("workspace/invalid-request", "Choose a project.");
    const { workspaceId } = request;
    const current = workspaces.harnessPreference(workspaceId);
    const models = await catalog.models().catch((error: unknown) => {
      if (error instanceof RpcError && error.code === "host/no-harness") return undefined;
      throw error;
    });
    const harnesses =
      models?.groups
        .filter((group) => group.models.length > 0)
        .map(({ id, name }) => ({ id, name })) ?? [];
    if (request.selection !== undefined) {
      const selection = projectHarnessSelectionSchema.safeParse(request.selection);
      if (!selection.success)
        throw new RpcError("workspace/invalid-request", "Choose a valid project default.");
      const next = selection.data;
      if (next.mode === "manual" && !harnesses.some(({ id }) => id === next.harnessId))
        throw new RpcError("workspace/harness-unavailable", "This Harness is unavailable.");
      workspaces.setHarnessSelection(workspaceId, next);
      return {};
    }
    return { selection: current.selection, harnesses };
  });
}
