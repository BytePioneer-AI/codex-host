import { remotePeerWorkspaceId, type RemotePeerColor } from "@codexhost/shared-contracts";
import type { WorkspaceView } from "./workspaces.ts";

export interface RemoteWorkspaceHost {
  hostId: string;
  online: boolean;
  epoch?: string | undefined;
  displayName?: string | undefined;
  color?: RemotePeerColor | undefined;
  state?: string | undefined;
  projects?: Array<{ id: string; name: string; path: string; threadIds: string[] }> | undefined;
}
export function remoteWorkspaceId(hostId: string, projectId: string | null): string {
  return remotePeerWorkspaceId(hostId, projectId);
}
export function remoteWorkspaceHostId(workspaceId: string): string | undefined {
  if (!workspaceId.startsWith("remote-workspace:")) return undefined;
  const payload = workspaceId.slice("remote-workspace:".length);
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0]
    ) {
      return parsed[0];
    }
  } catch {
    /* Non-base64url remote workspace IDs have no encoded hostId. */
  }
  return undefined;
}
export function remoteHostDisplayName(
  host: Pick<RemoteWorkspaceHost, "hostId" | "displayName">,
): string {
  if (host.displayName !== undefined) return host.displayName;
  if (host.hostId.startsWith("remote-control:")) return "Remote Control";
  if (host.hostId.startsWith("remote-wsl:")) {
    const raw = host.hostId.slice("remote-wsl:".length);
    try {
      return `WSL: ${decodeURIComponent(raw)}`;
    } catch {
      return `WSL: ${raw}`;
    }
  }
  return host.hostId.replace(/^remote-(?:peer|ssh-(?:discovered|codex-managed)):/u, "");
}
interface RemoteWorkspaceThread {
  sessionId: string;
  hostId: string;
  threadId: string;
  cwd: string;
  /** `null` marks an explicitly projectless Thread, which skips cwd-based grouping. */
  projectId?: string | null | undefined;
  peerWorkspaceId?: string;
}

/** Group only within a native registered remote project; never resolve remote paths locally. */
export function remoteWorkspaceGroups(
  hosts: Iterable<RemoteWorkspaceHost>,
  threads: Iterable<RemoteWorkspaceThread>,
): WorkspaceView[] {
  const normalize = (path: string) => {
    const p = path.replaceAll("\\", "/").replace(/\/+$/u, "");
    return /^[a-z]:/iu.test(p) ? p.toLowerCase() : p;
  };
  const rowsByHost = new Map<string, RemoteWorkspaceThread[]>();
  for (const row of threads) {
    let bucket = rowsByHost.get(row.hostId);
    if (bucket === undefined) {
      bucket = [];
      rowsByHost.set(row.hostId, bucket);
    }
    bucket.push(row);
  }
  const epochIso = new Date(0).toISOString();
  return [...hosts].flatMap((host) => {
    const remote = {
      hostId: host.hostId,
      displayName: remoteHostDisplayName(host),
      state: host.online
        ? "connected"
        : host.state === "connected"
          ? "disconnected"
          : (host.state ?? "disconnected"),
      ...(host.color !== undefined ? { color: host.color } : {}),
    };
    const projects = host.projects ?? [];
    type Project = NonNullable<RemoteWorkspaceHost["projects"]>[number];
    const threadToProject = new Map<string, Project>();
    const projectById = new Map<string, Project>();
    const idsByProject = new Map<Project, string[]>();
    for (const project of projects) {
      if (!projectById.has(project.id)) projectById.set(project.id, project);
      idsByProject.set(project, []);
      for (const threadId of project.threadIds) {
        if (!threadToProject.has(threadId)) threadToProject.set(threadId, project);
      }
    }
    const projectsByPathLen = projects
      .map((project) => ({
        project,
        root: normalize(project.path),
        prefix: `${normalize(project.path)}/`,
      }))
      .sort((a, b) => b.project.path.length - a.project.path.length);
    const rows = rowsByHost.get(host.hostId) ?? [];
    const matches: Array<Project | undefined> = [];
    const projectByAssignedCwd = new Map<string, Project | null>();
    for (const row of rows) {
      const explicit =
        threadToProject.get(row.threadId) ??
        (typeof row.projectId === "string" ? projectById.get(row.projectId) : undefined) ??
        (row.peerWorkspaceId !== undefined ? projectById.get(row.peerWorkspaceId) : undefined);
      if (explicit !== undefined) {
        const cwd = normalize(row.cwd);
        if (cwd) {
          const existing = projectByAssignedCwd.get(cwd);
          if (existing === undefined) projectByAssignedCwd.set(cwd, explicit);
          else if (existing !== null && existing.id !== explicit.id) {
            // Shared cwd assigned to different projects cannot be inferred safely.
            projectByAssignedCwd.set(cwd, null);
          }
        }
      }
      let match = explicit;
      if (match === undefined && row.projectId !== null && projectsByPathLen.length > 0) {
        const cwd = normalize(row.cwd);
        for (const candidate of projectsByPathLen) {
          if (cwd === candidate.root || cwd.startsWith(candidate.prefix)) {
            match = candidate.project;
            break;
          }
        }
      }
      matches.push(match);
    }
    const unmatchedIds: string[] = [];
    for (const [index, row] of rows.entries()) {
      let match = matches[index];
      if (match === undefined && row.projectId === undefined) {
        const cwd = normalize(row.cwd);
        const inherited = cwd ? projectByAssignedCwd.get(cwd) : undefined;
        if (inherited) match = inherited;
      }
      if (match !== undefined) idsByProject.get(match)?.push(row.sessionId);
      else unmatchedIds.push(row.sessionId);
    }
    const groups: Array<{ project: Project | undefined; ids: string[] }> = [
      ...projects.map((project) => ({ project, ids: idsByProject.get(project) ?? [] })),
      { project: undefined, ids: unmatchedIds },
    ];
    return groups
      .filter((group) => group.project || group.ids.length || projects.length === 0)
      .map(({ project, ids }) => ({
        workspaceId: remoteWorkspaceId(host.hostId, project?.id ?? null),
        path: project?.path ?? "",
        title: project?.name ?? remote.displayName,
        sessionIds: ids,
        createdAt: epochIso,
        updatedAt: epochIso,
        remote,
      }));
  });
}
