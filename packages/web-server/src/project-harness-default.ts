/** Web local-project Harness defaults and the unified Workspace Settings RPC. */
import { projectHarnessSelectionSchema, workspaceRootPathKey } from "@codexhost/shared-contracts";
import type { ChHarnessCatalog } from "./ch-harness-catalog.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";
import type { Workspaces } from "./workspaces.ts";

export function projectHarnessId(workspaces: Workspaces, workspaceId: string): string | undefined {
  const { selection, lastHarnessId } = workspaces.harnessPreference(workspaceId);
  if (selection.mode === "manual") return selection.harnessId;
  return selection.mode === "last" ? lastHarnessId : undefined;
}

async function listAvailableHarnesses(
  catalog: ChHarnessCatalog,
): Promise<{ id: string; name: string }[]> {
  const models = await catalog.models().catch((error: unknown) => {
    if (error instanceof RpcError && error.code === "host/no-harness") return undefined;
    throw error;
  });
  return (
    models?.groups
      .filter((group) => group.models.length > 0)
      .map(({ id, name }) => ({ id, name })) ?? []
  );
}

function sameRootOrder(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (path, index) => workspaceRootPathKey(path) === workspaceRootPathKey(right[index]!),
  );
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
    const harnesses = await listAvailableHarnesses(catalog);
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

  rpc.register("workspace/settings", async (args) => {
    const request = requestOf<{
      workspaceId?: unknown;
      title?: unknown;
      rootPaths?: unknown;
      expectedRootPaths?: unknown;
      selection?: unknown;
    }>(args);
    if (typeof request?.workspaceId !== "string" || !request.workspaceId) {
      throw new RpcError("workspace/invalid-request", "Choose a workspace.");
    }
    const { workspaceId } = request;
    const existing = workspaces.get(workspaceId);
    if (!existing) {
      throw new RpcError("workspace/not-found", `Unknown workspace ${workspaceId}`, {
        workspaceId,
      });
    }
    if (existing.remote) {
      throw new RpcError("workspace/invalid-request", "Remote workspaces cannot be edited here.");
    }
    const harnesses = await listAvailableHarnesses(catalog);
    const currentRoots = workspaces.rootPathsOf(workspaceId);
    const hasMutation =
      request.title !== undefined ||
      request.rootPaths !== undefined ||
      request.selection !== undefined;
    if (!hasMutation) {
      return {
        workspaceId,
        title: existing.title,
        rootPaths: currentRoots,
        selection: workspaces.harnessPreference(workspaceId).selection,
        harnesses,
      };
    }

    let nextTitle: string | undefined;
    if (request.title !== undefined) {
      if (typeof request.title !== "string" || !request.title.trim()) {
        throw new RpcError("workspace/invalid-request", "Workspace name cannot be empty.");
      }
      const trimmed = request.title.trim();
      if (
        trimmed !== existing.title &&
        workspaces
          .list()
          .some(
            (candidate) =>
              !candidate.remote &&
              candidate.workspaceId !== workspaceId &&
              candidate.title === trimmed,
          )
      ) {
        throw new RpcError(
          "workspace/name-conflict",
          `Workspace name '${trimmed}' is already in use.`,
          {
            name: trimmed,
          },
        );
      }
      if (trimmed !== existing.title) nextTitle = trimmed;
    }

    let nextRoots: string[] | undefined;
    let expectedRoots: string[] | undefined;
    if (request.rootPaths !== undefined) {
      if (request.expectedRootPaths !== undefined) {
        if (
          !Array.isArray(request.expectedRootPaths) ||
          !request.expectedRootPaths.every(
            (entry) => typeof entry === "string" && entry.trim().length > 0,
          )
        ) {
          throw new RpcError("workspace/invalid-request", "Invalid expected workspace folders.");
        }
        expectedRoots = request.expectedRootPaths.map((entry) => entry.trim());
        if (!sameRootOrder(expectedRoots, currentRoots)) {
          throw new RpcError(
            "workspace/conflict",
            "Workspace folders changed in another window. Reopen workspace settings to review the latest folders.",
          );
        }
      }
      if (
        !Array.isArray(request.rootPaths) ||
        request.rootPaths.length === 0 ||
        !request.rootPaths.every((entry) => typeof entry === "string" && entry.trim().length > 0)
      ) {
        throw new RpcError("workspace/invalid-path", "A workspace requires at least one folder.", {
          path: "",
        });
      }
      const candidateRoots = request.rootPaths.map((entry) => entry.trim());
      if (!sameRootOrder(candidateRoots, currentRoots)) {
        nextRoots = candidateRoots;
      }
    }

    let nextSelection = undefined;
    if (request.selection !== undefined) {
      const parsed = projectHarnessSelectionSchema.safeParse(request.selection);
      if (!parsed.success) {
        throw new RpcError("workspace/invalid-request", "Choose a valid default Harness.");
      }
      const selection = parsed.data;
      if (selection.mode === "manual" && !harnesses.some(({ id }) => id === selection.harnessId)) {
        throw new RpcError("workspace/harness-unavailable", "This Harness is unavailable.");
      }
      nextSelection = selection;
    }

    const previousSelection = workspaces.harnessPreference(workspaceId).selection;
    if (nextSelection !== undefined) {
      workspaces.setHarnessSelection(workspaceId, nextSelection);
    }
    let updatedWorkspace = existing;
    if (nextTitle !== undefined || nextRoots !== undefined) {
      try {
        const updated = await workspaces.updateWorkspace(workspaceId, {
          ...(nextTitle !== undefined ? { title: nextTitle } : {}),
          ...(nextRoots !== undefined
            ? {
                rootPaths: nextRoots,
                ...(expectedRoots ? { expectedRootPaths: expectedRoots } : {}),
              }
            : {}),
        });
        updatedWorkspace = updated.workspace;
      } catch (error) {
        if (nextSelection !== undefined) {
          try {
            workspaces.setHarnessSelection(workspaceId, previousSelection);
          } catch {
            // Preserve the primary failure when rollback also cannot write.
          }
        }
        throw error;
      }
    }

    return {
      workspace: updatedWorkspace,
      workspaceId: updatedWorkspace.workspaceId,
      title: updatedWorkspace.title,
      rootPaths: workspaces.rootPathsOf(updatedWorkspace.workspaceId),
      selection: workspaces.harnessPreference(updatedWorkspace.workspaceId).selection,
      harnesses,
    };
  });
}
