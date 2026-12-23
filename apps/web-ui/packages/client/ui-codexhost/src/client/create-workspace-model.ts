/**
 * Pure domain helpers for the unified "Create workspace" modal:
 * initial host resolution (local vs remote peer, including offline peers),
 * directory listing normalization, basename derivation, and local create+rename flow.
 */
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import {
  workspaceRootPathKey,
  type ProjectHarnessSelection,
  type RemotePeerListDirsResult,
} from "@codexhost/shared-contracts";
import type { RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";

export const LOCAL_HOST_TARGET = "local" as const;

/** Harnesses that natively receive multi-folder additional directory permissions. */
export const MULTI_ROOT_NATIVE_HARNESSES = [
  { id: "codex", label: "Codex" },
  { id: "claude-code", label: "Claude Code" },
  { id: "antigravity", label: "Antigravity" },
] as const;

export interface WorkspaceSettingsResponse {
  readonly workspaceId: string;
  readonly title: string;
  readonly rootPaths: string[];
  readonly selection: ProjectHarnessSelection;
  readonly harnesses: { readonly id: string; readonly name: string }[];
}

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

/** Return the parent directory of `rawPath`, or `undefined` when at root/empty. */
export function parentDirectoryOf(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const { segments } = splitDirectoryPathSegments(rawPath);
  if (segments.length < 2) return undefined;
  return segments[segments.length - 2]?.path;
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

/** Compare two ordered root folder lists using host-aware path identity. */
export function sameRootPaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (path, index) => workspaceRootPathKey(path) === workspaceRootPathKey(right[index]!),
  );
}

/**
 * Check whether another local workspace already uses `title` (ignoring a workspace
 * that already owns `targetPath` on create, or `excludeWorkspaceId` on edit).
 */
export function hasLocalWorkspaceNameConflict(
  workspaces: readonly WorkspaceView[],
  title: string,
  targetPath?: string,
  excludeWorkspaceId?: WorkspaceId,
): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  const normalizedTarget = targetPath?.trim();
  return workspaces.some(
    (workspace) =>
      workspace.remote === undefined &&
      workspace.title === trimmed &&
      (excludeWorkspaceId === undefined || workspace.workspaceId !== excludeWorkspaceId) &&
      (normalizedTarget === undefined ||
        normalizedTarget === "" ||
        workspace.path !== normalizedTarget),
  );
}

/** Read or update unified local workspace settings via `workspace/settings`. */
export async function callWorkspaceSettings(
  request: {
    workspaceId: WorkspaceId;
    title?: string;
    rootPaths?: readonly string[];
    expectedRootPaths?: readonly string[];
    selection?: ProjectHarnessSelection;
  },
  signal?: AbortSignal,
): Promise<WorkspaceSettingsResponse> {
  const method = "workspace/settings";
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: globalThis.crypto?.randomUUID?.() ?? `workspace-settings-${Date.now()}`,
      method,
      payload: { args: { request } },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result } = (await response.json()) as {
    result:
      { ok: true; value: WorkspaceSettingsResponse } | { ok: false; error: { message: string } };
  };
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/** Atomically create a local multi-root workspace with optional custom name. */
export async function createLocalMultiRootWorkspace(
  creator: LocalWorkspaceCreator,
  rootPaths: readonly string[],
  customTitle?: string,
  sectionId?: string,
): Promise<LocalWorkspaceCreateOutcome> {
  if (rootPaths.length <= 1) {
    return createLocalWorkspaceWithTitle(creator, rootPaths[0] ?? "", customTitle, sectionId);
  }
  const trimmedTitle = customTitle?.trim() ?? "";
  const method = "workspace/create";
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: globalThis.crypto?.randomUUID?.() ?? `workspace-create-${Date.now()}`,
      method,
      payload: {
        args: {
          request: {
            path: rootPaths[0],
            rootPaths,
            ...(trimmedTitle !== "" ? { title: trimmedTitle } : {}),
          },
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { result } = (await response.json()) as {
    result:
      { ok: true; value: { workspace: WorkspaceView } } | { ok: false; error: { message: string } };
  };
  if (!result.ok) throw new Error(result.error.message);
  const workspace = result.value.workspace;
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
    ...(sectionMoveError === undefined ? {} : { sectionMoveError }),
  };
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
