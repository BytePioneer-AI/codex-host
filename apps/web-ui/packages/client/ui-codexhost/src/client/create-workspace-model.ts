/**
 * Pure domain helpers for the unified "Create workspace" modal:
 * initial host resolution (local vs remote peer, including offline peers),
 * directory listing normalization, basename derivation, and local create+rename flow.
 */
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { RemotePeerListDirsResult } from "@codexhost/shared-contracts";
import type { RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";

export const LOCAL_HOST_TARGET = "local" as const;

export type CreateWorkspaceHostTarget = typeof LOCAL_HOST_TARGET | string;

export interface CreateWorkspaceOpenOptions {
  readonly hostId?: string;
  readonly preferRemote?: boolean;
  readonly sectionId?: string;
}

export interface UnifiedDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly hidden?: boolean;
}

export interface UnifiedDirectoryListing {
  readonly path: string;
  readonly parentPath: string | null;
  readonly homeDir?: string;
  readonly entries: readonly UnifiedDirectoryEntry[];
  readonly truncated?: boolean;
}

export interface DirectoryPathSegment {
  readonly name: string;
  readonly path: string;
}

export interface DirectoryPathSegmentsResult {
  readonly separator: "/" | "\\";
  readonly segments: readonly DirectoryPathSegment[];
}

/**
 * Split a POSIX or Windows directory path into clickable ancestor segments from root/drive
 * through the current directory, without collapsing the home directory into an icon.
 */
export function splitDirectoryPathSegments(rawPath: string): DirectoryPathSegmentsResult {
  const trimmed = rawPath.trim();
  if (!trimmed) return { separator: "/", segments: [] };

  const isWin =
    (trimmed.includes("\\") && !trimmed.startsWith("/")) || /^[A-Za-z]:(?:[\\/]|$)/u.test(trimmed);

  if (isWin) {
    const normalized = trimmed.replace(/\//gu, "\\");
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/u.exec(normalized);
    if (uncMatch) {
      const rootPath = uncMatch[1] ?? "";
      const rest = (uncMatch[2] ?? "").replace(/^\\+|\\+$/gu, "");
      const parts = rest ? rest.split(/\\+/u).filter(Boolean) : [];
      const segments: DirectoryPathSegment[] = [{ name: rootPath, path: rootPath }];
      let acc = rootPath;
      for (const part of parts) {
        acc = `${acc}\\${part}`;
        segments.push({ name: part, path: acc });
      }
      return { separator: "\\", segments };
    }

    const driveMatch = /^([A-Za-z]:)(?:\\(.*))?$/u.exec(normalized);
    if (driveMatch) {
      const drive = driveMatch[1] ?? "";
      const rootPath = `${drive}\\`;
      const rest = (driveMatch[2] ?? "").replace(/^\\+|\\+$/gu, "");
      const parts = rest ? rest.split(/\\+/u).filter(Boolean) : [];
      const segments: DirectoryPathSegment[] = [{ name: drive, path: rootPath }];
      let acc = rootPath;
      for (const part of parts) {
        acc = acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`;
        segments.push({ name: part, path: acc });
      }
      return { separator: "\\", segments };
    }

    const stripped = normalized.replace(/\\+$/u, "");
    const parts = stripped.split(/\\+/u).filter(Boolean);
    const segments: DirectoryPathSegment[] = [];
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}\\${part}` : part;
      segments.push({ name: part, path: acc });
    }
    return { separator: "\\", segments };
  }

  if (/^\/+$/u.test(trimmed)) {
    return { separator: "/", segments: [{ name: "/", path: "/" }] };
  }

  const isAbsolute = trimmed.startsWith("/");
  const stripped = trimmed.replace(/\/+$/u, "");
  const parts = stripped.split("/").filter(Boolean);
  const segments: DirectoryPathSegment[] = isAbsolute ? [{ name: "/", path: "/" }] : [];
  let acc = "";
  for (const part of parts) {
    acc = isAbsolute ? `${acc}/${part}` : acc ? `${acc}/${part}` : part;
    segments.push({ name: part, path: acc });
  }
  return { separator: "/", segments };
}

export interface LocalWorkspaceCreator {
  create(input: { path: string }): Promise<WorkspaceView>;
  rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView>;
  moveWorkspaceToSection?(workspaceId: WorkspaceId, sectionId: string | null): Promise<void>;
}

export interface LocalWorkspaceCreateOutcome {
  readonly workspace: WorkspaceView;
  readonly renameError?: string;
  readonly sectionMoveError?: string;
}

/** Whether a host identifier belongs to a CodexHost Remote Peer (`remote-peer:*`). */
export function isRemotePeerHostId(hostId: string | undefined): hostId is string {
  return typeof hostId === "string" && hostId.startsWith("remote-peer:");
}

/**
 * Resolve which host target should be selected when opening the unified Create Workspace modal.
 * - Explicit `"local"` or non-peer remote hosts (e.g. SSH-managed / remote-control) select `"local"`.
 * - Explicit `remote-peer:*` selects that peer even if currently offline so the UI can explain
 *   its offline state and offer switching to another online host or This computer.
 * - `preferRemote` (without an explicit peer hostId) picks the first connected enabled peer,
 *   then the first enabled peer, falling back to `"local"` when none exist.
 */
export function resolveInitialHostTarget(
  options: CreateWorkspaceOpenOptions,
  peers: readonly RemotePeerSummaryWithSsh[],
): CreateWorkspaceHostTarget {
  const { hostId, preferRemote } = options;
  if (hostId === LOCAL_HOST_TARGET) return LOCAL_HOST_TARGET;

  if (isRemotePeerHostId(hostId)) {
    const matched = peers.find((peer) => peer.hostId === hostId);
    if (matched !== undefined) return matched.hostId;
    return LOCAL_HOST_TARGET;
  }

  if (hostId !== undefined && hostId !== "") {
    return LOCAL_HOST_TARGET;
  }

  if (preferRemote === true) {
    const enabled = peers.filter((peer) => peer.enabled);
    const connected = enabled.find((peer) => peer.state === "connected");
    if (connected !== undefined) return connected.hostId;
    if (enabled[0] !== undefined) return enabled[0].hostId;
  }

  return LOCAL_HOST_TARGET;
}

/** Extract the final folder name from a POSIX or Windows path. */
export function folderBasename(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const isWin = trimmed.includes("\\") && !trimmed.startsWith("/");
  if (isWin) {
    if (/^[A-Za-z]:\\?$/u.test(trimmed)) return `${trimmed.slice(0, 2)}\\`;
    const stripped = trimmed.replace(/\\+$/u, "");
    const parts = stripped.split(/\\+/u).filter(Boolean);
    return parts[parts.length - 1] ?? stripped;
  }
  if (/^\/+$/u.test(trimmed)) return "/";
  const stripped = trimmed.replace(/\/+$/u, "");
  const parts = stripped.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? stripped;
}

/** Normalize a local `directoryPicker/list` response into the shared browser model. */
export function normalizeLocalDirectoryListing(listing: DirectoryListing): UnifiedDirectoryListing {
  const parentCrumb =
    listing.crumbs.length >= 2 ? listing.crumbs[listing.crumbs.length - 2] : undefined;
  return {
    path: listing.path,
    parentPath: parentCrumb?.path ?? null,
    homeDir: listing.home,
    entries: listing.entries.map((entry) => ({
      name: entry.name,
      path: entry.path,
      hidden: entry.hidden,
    })),
    ...(listing.truncated !== undefined ? { truncated: listing.truncated } : {}),
  };
}

/** Normalize a remote `codexhost/remote-peers/listDirs` response into the shared browser model. */
export function normalizeRemoteDirectoryListing(
  result: RemotePeerListDirsResult,
): UnifiedDirectoryListing {
  return {
    path: result.path,
    parentPath: result.parentPath,
    ...(result.homeDir !== undefined ? { homeDir: result.homeDir } : {}),
    entries: result.entries.map((entry) => ({
      name: entry.name,
      path: entry.path,
    })),
  };
}

/** Extract a human-readable message from RPC or standard Error rejections. */
export function extractErrorMessage(cause: unknown): string {
  if (cause !== null && typeof cause === "object" && "rpcError" in cause) {
    const rpcError = (cause as { rpcError?: unknown }).rpcError;
    if (
      rpcError !== null &&
      typeof rpcError === "object" &&
      "message" in rpcError &&
      typeof (rpcError as { message?: unknown }).message === "string"
    ) {
      return (rpcError as { message: string }).message;
    }
  }
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Check whether another local workspace already uses `title` (ignoring a workspace
 * that already owns `targetPath`, since adopting an existing path updates it idempotently).
 */
export function hasLocalWorkspaceNameConflict(
  workspaces: readonly WorkspaceView[],
  title: string,
  targetPath?: string,
): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  const normalizedTarget = targetPath?.trim();
  return workspaces.some(
    (workspace) =>
      workspace.remote === undefined &&
      workspace.title === trimmed &&
      (normalizedTarget === undefined ||
        normalizedTarget === "" ||
        workspace.path !== normalizedTarget),
  );
}

/**
 * Create a local workspace using the exact `workspace/create({ path })` contract,
 * apply an optional custom display name via `workspace/rename` when provided,
 * and optionally assign the created workspace into a custom sidebar section.
 */
export async function createLocalWorkspaceWithTitle(
  creator: LocalWorkspaceCreator,
  path: string,
  customTitle?: string,
  sectionId?: string,
): Promise<LocalWorkspaceCreateOutcome> {
  const created = await creator.create({ path });
  let workspace = created;
  let renameError: string | undefined;
  const trimmedTitle = customTitle?.trim() ?? "";
  if (trimmedTitle !== "" && trimmedTitle !== created.title) {
    try {
      workspace = await creator.rename(created.workspaceId, trimmedTitle);
    } catch (cause: unknown) {
      renameError = extractErrorMessage(cause);
    }
  }
  let sectionMoveError: string | undefined;
  if (
    sectionId !== undefined &&
    sectionId !== "" &&
    typeof creator.moveWorkspaceToSection === "function"
  ) {
    try {
      await creator.moveWorkspaceToSection(workspace.workspaceId, sectionId);
    } catch (cause: unknown) {
      sectionMoveError = extractErrorMessage(cause);
    }
  }
  return {
    workspace,
    ...(renameError === undefined ? {} : { renameError }),
    ...(sectionMoveError === undefined ? {} : { sectionMoveError }),
  };
}
