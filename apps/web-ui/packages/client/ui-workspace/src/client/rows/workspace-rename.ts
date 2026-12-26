import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { workspaceDisplayTitle } from "@deepseek-ai/dsh-api-workspace-controller/default-workspace";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";

/** Target workspace metadata tracked while the rename modal is open. */
export interface WorkspaceRenameTarget {
  readonly workspaceId: WorkspaceId;
  readonly storedTitle: string;
  readonly displayTitle: string;
  readonly path: string;
  readonly remoteHostId?: string | undefined;
  readonly defaultStoredTitle: string;
  readonly defaultDisplayTitle: string;
}

/**
 * Derive the default stored title for a workspace directory path.
 * Mirrors backend `basename(path) || path` for POSIX and Windows paths,
 * preserving filesystem roots (`/` and `C:\`).
 */
export function defaultWorkspaceStoredTitle(path: string | undefined): string {
  const trimmed = path?.trim() ?? "";
  if (trimmed === "") return "";
  if (/^[A-Za-z]:[/\\]*$/u.test(trimmed)) {
    return `${trimmed.slice(0, 2)}\\`;
  }
  if (/^[/\\]+$/u.test(trimmed)) {
    return trimmed.startsWith("\\") ? "\\" : "/";
  }
  const segment = workspaceTitleOf(trimmed);
  return segment !== "" ? segment : trimmed;
}

export function workspaceRenameTarget(
  stored: WorkspaceView | undefined,
  workspaceId: WorkspaceId,
  displayTitle: string,
  defaultWorkspaceName: string,
): WorkspaceRenameTarget {
  const path = stored?.path ?? "";
  const defaultStoredTitle = defaultWorkspaceStoredTitle(path);
  return {
    workspaceId,
    storedTitle: stored?.title ?? displayTitle,
    displayTitle,
    path,
    remoteHostId: stored?.remote?.hostId,
    defaultStoredTitle,
    defaultDisplayTitle:
      defaultStoredTitle === ""
        ? ""
        : workspaceDisplayTitle(defaultStoredTitle, defaultWorkspaceName),
  };
}

/** Whether a workspace currently uses a display alias that differs from its default folder name. */
export function hasCustomWorkspaceTitle(storedTitle: string, path: string | undefined): boolean {
  const defaultTitle = defaultWorkspaceStoredTitle(path);
  return defaultTitle !== "" && storedTitle.trim() !== defaultTitle;
}

/**
 * Convert a trimmed user draft back into the persisted title sent to `workspace/rename`.
 * When the draft matches the localized default label (e.g. `Default workspace` for
 * `default-workspace`), returns the language-neutral `defaultStoredTitle`.
 */
export function resolveWorkspaceRenameTitle(
  draft: string,
  target: Pick<WorkspaceRenameTarget, "defaultStoredTitle" | "defaultDisplayTitle">,
): string {
  const trimmed = draft.trim();
  if (trimmed === "") return "";
  if (target.defaultStoredTitle !== "" && trimmed === target.defaultDisplayTitle) {
    return target.defaultStoredTitle;
  }
  return trimmed;
}

/**
 * Whether another workspace on the same host already uses the proposed custom title.
 * Restoring a workspace back to its own default folder name is never blocked so
 * multiple same-named directories (e.g. two `app` folders) can always reset cleanly.
 */
export function hasWorkspaceRenameConflict(
  workspaces: readonly Pick<WorkspaceView, "workspaceId" | "title" | "remote">[],
  target: Pick<WorkspaceRenameTarget, "workspaceId" | "remoteHostId" | "defaultStoredTitle">,
  candidateDisplayTitle: string,
  candidateStoredTitle: string,
): boolean {
  const displayTrimmed = candidateDisplayTitle.trim();
  const storedTrimmed = candidateStoredTitle.trim();
  if (displayTrimmed === "" || storedTrimmed === "") return false;
  if (target.defaultStoredTitle !== "" && storedTrimmed === target.defaultStoredTitle) {
    return false;
  }
  const targetHostId = target.remoteHostId ?? "";
  return workspaces.some(
    (workspace) =>
      workspace.workspaceId !== target.workspaceId &&
      (workspace.remote?.hostId ?? "") === targetHostId &&
      workspace.title === displayTrimmed,
  );
}
