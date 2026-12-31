/** A native execution cwd is not proof that the user selected a project. */
import { resolve, relative, isAbsolute, sep } from "node:path";
import { desktopProjectPathKey } from "@codexhost/shared-contracts";
import type { ChProjectSnapshot } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-types.ts";

export function insideProjectFolder(root: string, cwd: string): boolean {
  const path = relative(resolve(root), resolve(cwd));
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

/** Return the selected GUI project's root for navigation, never change execution cwd.
 * @param snapshot Current native local projects and projectless classification.
 * @param threadId Canonical CH Thread ID.
 * @param cwd Actual execution directory.
 * @returns Project group root, or undefined for unselected/generated directories.
 */
export function projectGroupRoot(
  snapshot: ChProjectSnapshot,
  threadId: string,
  cwd: string,
  project = snapshot.projects.find((item) => item.id === snapshot.assignments[threadId]),
): string | undefined {
  const roots = project?.rootPaths ?? snapshot.projects.flatMap((item) => item.rootPaths);
  if (!project && snapshot.projectless.includes(threadId)) return undefined;
  const matches = roots
    .map((root) => resolve(root))
    .filter((root) => insideProjectFolder(root, cwd));
  const match = matches.sort((a, b) => b.length - a.length)[0];
  if (match !== undefined) {
    // A folder is the Workspace of the earliest project whose first root it is. A Thread
    // assigned to a different project that also lists the folder stays with its own project,
    // as Desktop shows it.
    const owner = snapshot.projects.find(
      (item) => item.rootPaths[0] !== undefined && resolve(item.rootPaths[0]) === match,
    );
    if (!project || !owner || owner === project) return match;
  }
  // An explicitly assigned worktree may live outside its parent project's root.
  return project?.rootPaths[0];
}

/** Resolve membership for both catalog rows and independent thread/read snapshots. */
export function listWorkspaceResolver(
  snapshot: ChProjectSnapshot,
  projectless: ReadonlySet<string>,
) {
  const projects = new Map(snapshot.projects.map((project) => [project.id, project]));
  const selected = new Map<string, { id: string; cwd: string; root: string | null }>();
  return (row: ChThread): ChThread => {
    const id =
      row.projectId && projects.has(row.projectId)
        ? row.projectId
        : snapshot.assignments[row.id] || row.projectId;
    if (!id) return projectless.has(row.id) ? { ...row, workspaceKind: "projectless" } : row;
    let entry = selected.get(row.id);
    if (!entry || entry.id !== id || entry.cwd !== row.cwd) {
      const project = projects.get(id);
      const root = project && projectGroupRoot(snapshot, row.id, row.cwd, project);
      entry = { id, cwd: row.cwd, root: root ?? null };
      selected.set(row.id, entry);
    }
    return { ...row, projectId: id, projectPath: entry.root };
  };
}

/** Only a registered root can infer native project membership from an ordinary local cwd. */
export function nativeProjectRootOwners(projects: ChProjectSnapshot["projects"]) {
  const owners = new Map<
    string,
    { path: string; projectId: string; priority: number; createdAt: number | undefined }
  >();
  for (const project of projects) {
    for (const [index, path] of project.rootPaths.entries()) {
      const key = desktopProjectPathKey(path);
      // A dedicated project owns a shared root before a multi-root project, then its primary root.
      const priority = project.rootPaths.length === 1 ? 2 : index === 0 ? 1 : 0;
      const current = owners.get(key);
      if (current && priority === current.priority) {
        // Older Hosts omit creation time. Keep their original catalog order on equal priority.
        if (project.createdAt === undefined || current.createdAt === undefined) continue;
        if (project.createdAt > current.createdAt) continue;
        if (
          project.createdAt === current.createdAt &&
          project.id.localeCompare(current.projectId) <= 0
        )
          continue;
      } else if (current && priority < current.priority) continue;
      owners.set(key, { path, projectId: project.id, priority, createdAt: project.createdAt });
    }
  }
  return owners;
}
