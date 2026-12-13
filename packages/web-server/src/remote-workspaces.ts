import { remotePeerWorkspaceId, type RemotePeerColor } from "@codexhost/shared-contracts";
import type { WorkspaceView } from "./workspaces.ts";

export interface RemoteWorkspaceHost {
  hostId: string;
  online: boolean;
  epoch?: string | undefined;
  displayName?: string | undefined;
  color?: RemotePeerColor | undefined;
  state?: string | undefined;
  projects?:
    | Array<{
        id: string;
        name: string;
        path: string;
        threadIds: string[];
        pinned?: boolean | undefined;
        defaultHarnessId?: string | undefined;
      }>
    | undefined;
}
export function remoteWorkspaceId(hostId: string, projectId: string | null): string {
  return remotePeerWorkspaceId(hostId, projectId);
}
export function remoteWorkspaceIdentity(
  workspaceId: string,
): { readonly hostId: string; readonly projectId: string | null } | undefined {
  if (!workspaceId.startsWith("remote-workspace:")) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(workspaceId.slice("remote-workspace:".length), "base64url").toString("utf8"),
    );
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      (parsed[1] === null || (typeof parsed[1] === "string" && parsed[1].length > 0)) &&
      remoteWorkspaceId(parsed[0], parsed[1]) === workspaceId
    ) {
      return { hostId: parsed[0], projectId: parsed[1] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}
export function remoteHostDisplayName(
  host: Pick<RemoteWorkspaceHost, "hostId" | "displayName">,
): string {
  return (
    host.displayName ??
    (host.hostId.startsWith("remote-control:")
      ? "Remote Control"
      : host.hostId.replace(/^remote-(?:peer|ssh-(?:discovered|codex-managed)):/u, ""))
  );
}
/** Group only within a native registered remote project; never resolve remote paths locally. */
export function remoteWorkspaceGroups(
  hosts: Iterable<RemoteWorkspaceHost>,
  threads: Iterable<{
    sessionId: string;
    hostId: string;
    threadId: string;
    cwd: string;
    projectId?: string | undefined;
  }>,
): WorkspaceView[] {
  const normalize = (path: string) => {
    const p = path.replaceAll("\\", "/").replace(/\/+$/u, "");
    return /^[a-z]:/iu.test(p) ? p.toLowerCase() : p;
  };
  type Row = {
    sessionId: string;
    hostId: string;
    threadId: string;
    cwd: string;
    projectId?: string | undefined;
  };
  const rowsByHost = new Map<string, Row[]>();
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
    const unmatchedIds: string[] = [];
    for (const row of rowsByHost.get(host.hostId) ?? []) {
      let match =
        threadToProject.get(row.threadId) ??
        (row.projectId !== undefined ? projectById.get(row.projectId) : undefined);
      if (match === undefined && projectsByPathLen.length > 0) {
        const cwd = normalize(row.cwd);
        for (const candidate of projectsByPathLen) {
          if (cwd === candidate.root || cwd.startsWith(candidate.prefix)) {
            match = candidate.project;
            break;
          }
        }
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
