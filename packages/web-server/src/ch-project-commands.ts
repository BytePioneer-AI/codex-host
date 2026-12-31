import { randomUUID } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import type { ClientWorkspaceSnapshot } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { RpcError } from "./transport.ts";
import { assertWorkspaceRootRevision, normalizeAsyncLocalRootPaths } from "./workspace-roots.ts";
import { nativeProjectWorkspaceId, type ProjectCommands, type Workspaces } from "./workspaces.ts";

/** Project mutations share the native catalog and never edit the Web workspace file. */
export function nativeProjectCommands(
  host: Pick<ChHostClient, "request">,
  workspaces: Workspaces,
  refresh: () => Promise<void>,
  assignSession: (sessionId: string, projectId: string) => Promise<void>,
): ProjectCommands {
  let pending = Promise.resolve();
  const mutate = <T>(operation: () => Promise<T>): Promise<T | undefined> => {
    const result = pending.then(async () => {
      await refresh();
      return workspaces.usesNativeProjects ? operation() : undefined;
    });
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const projectId = (workspaceId: string) => {
    const id = workspaces.get(workspaceId)?.projectId;
    if (!id) throw new RpcError("workspace/not-found", "The Codex project is no longer available.");
    return id;
  };
  const refreshCommitted = async () => {
    try {
      await refresh();
    } catch {
      throw new RpcError(
        "workspace/refresh-failed",
        "Codex confirmed the change. Refresh the project list.",
      );
    }
  };
  return {
    create: (path, options) =>
      mutate(async () => {
        const normalized = options?.rootPaths?.length
          ? await normalizeAsyncLocalRootPaths(options.rootPaths)
          : await normalizeAsyncLocalRootPaths([path]);
        const absolute = normalized[0]!;
        const customTitle = options?.title?.trim();
        if (options?.title !== undefined && !customTitle) {
          throw new RpcError("workspace/invalid-request", "Workspace name cannot be empty.");
        }
        if (normalized.length === 1) {
          const existing = workspaces.byExactPath(absolute);
          if (existing) return { workspace: existing, created: false };
          const legacy = await host.request<ClientWorkspaceSnapshot>(
            "codexhost/workspace/read",
            {},
          );
          if (
            legacy.projects.some(({ rootPaths }) =>
              rootPaths.some((root) => isAbsolute(root) && resolve(root) === absolute),
            )
          )
            throw new RpcError(
              "workspace/legacy-project-conflict",
              "This folder is already registered in Codex Desktop but has not synced to the native project list. Check the project in Codex Desktop, then refresh the Web project list.",
              { path: absolute },
            );
        }
        const { project } = await host.request<{ project: { id: string } }>("project/create", {
          name: customTitle || basename(absolute) || absolute,
          roots: normalized.map((rootPath) => ({ path: rootPath })),
          idempotencyKey: randomUUID(),
        });
        await refreshCommitted();
        const workspace = workspaces.get(nativeProjectWorkspaceId(project.id));
        if (!workspace)
          throw new RpcError(
            "workspace/refresh-failed",
            "Codex confirmed the new project. Refresh the project list.",
          );
        workspaces.appendToDisplayOrderIfPresent(workspace.workspaceId);
        return { workspace, created: true };
      }),
    rename: (workspaceId, title) =>
      mutate(async () => {
        const trimmed = title.trim();
        if (!trimmed)
          throw new RpcError("workspace/invalid-name", "Workspace name cannot be empty.");
        await host.request("project/update", { projectId: projectId(workspaceId), name: trimmed });
        workspaces.removeNativeTitleOverride(workspaceId);
        await refreshCommitted();
        const workspace = workspaces.get(workspaceId);
        if (!workspace)
          throw new RpcError("workspace/not-found", "The Codex project is no longer available.");
        if (workspace.title !== trimmed) {
          return {
            workspace: workspaces.setNativeTitleOverride(workspaceId, workspace.title, trimmed),
          };
        }
        return { workspace };
      }),
    update: (workspaceId, patch) =>
      mutate(async () => {
        const name = patch.title !== undefined ? patch.title.trim() : undefined;
        if (name !== undefined && !name) {
          throw new RpcError("workspace/invalid-request", "Workspace name cannot be empty.");
        }
        const roots =
          patch.rootPaths !== undefined
            ? (await normalizeAsyncLocalRootPaths(patch.rootPaths)).map((path) => ({ path }))
            : undefined;
        assertWorkspaceRootRevision(patch.expectedRootPaths, workspaces.rootPathsOf(workspaceId));
        if (name !== undefined || roots !== undefined) {
          await host.request("project/update", {
            projectId: projectId(workspaceId),
            ...(name !== undefined ? { name } : {}),
            ...(roots !== undefined ? { roots } : {}),
          });
          if (name !== undefined) workspaces.removeNativeTitleOverride(workspaceId);
          await refreshCommitted();
        }
        const workspace = workspaces.get(workspaceId);
        if (!workspace)
          throw new RpcError("workspace/not-found", "The Codex project is no longer available.");
        return name !== undefined && workspace.title !== name
          ? { workspace: workspaces.setNativeTitleOverride(workspaceId, workspace.title, name) }
          : { workspace };
      }),
    delete: (workspaceId) =>
      mutate(async () => {
        await host.request("project/delete", { projectId: projectId(workspaceId) });
        await refreshCommitted();
        if (workspaces.get(workspaceId))
          throw new RpcError(
            "workspace/refresh-failed",
            "Codex confirmed the removal. Refresh the project list.",
          );
        workspaces.removeFromDisplayOrder(workspaceId);
        workspaces.removePinnedWorkspaceOverride(workspaceId);
        workspaces.removeNativeTitleOverride(workspaceId);
        workspaces.removeHarnessPreference(workspaceId);
        return { deleted: true };
      }),
    insertBefore: (workspaceId, beforeWorkspaceId) =>
      mutate(async () => {
        if (
          workspaces.isRemote(workspaceId) ||
          (beforeWorkspaceId !== undefined && workspaces.isRemote(beforeWorkspaceId))
        ) {
          return undefined;
        }
        if (workspaceId !== beforeWorkspaceId) {
          await host.request("project/move", {
            projectId: projectId(workspaceId),
            beforeProjectId: beforeWorkspaceId ? projectId(beforeWorkspaceId) : null,
          });
          await refreshCommitted();
          workspaces.reorderDisplayOrderIfPresent(workspaceId, beforeWorkspaceId);
        }
        return { workspaceIds: workspaces.list().map((workspace) => workspace.workspaceId) };
      }),
    insertSessionBefore: (workspaceId, sessionId, beforeSessionId) =>
      mutate(async () => {
        const target = workspaces.get(workspaceId);
        // Persist a cross-project move in Codex first; a failure leaves the projection untouched.
        if (!target?.sessionIds.includes(sessionId))
          await assignSession(sessionId, projectId(workspaceId));
        return {
          workspace: workspaces.placeNativeSession(workspaceId, sessionId, beforeSessionId),
        };
      }),
  };
}
