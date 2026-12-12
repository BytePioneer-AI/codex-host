import path from "node:path";
import { desktopProjectPathKey, type ClientWorkspaceSnapshot } from "@codexhost/shared-contracts";

import { isSyntheticOrigin } from "./external-client-origin.js";
import { readNativeWorkspaceSnapshot } from "./native-workspace-snapshot.js";

export interface DelegatedParentProjectInput {
  cwd?: string;
  projectId?: string;
  projectless?: boolean;
}

export interface ResolveDelegatedProjectIdInput {
  environment: NodeJS.ProcessEnv;
  parentThreadId: string;
  parent: DelegatedParentProjectInput;
  selectedCwd: string;
  /** Lists the child owner's native projects (`undefined` when `project/list` is unsupported). */
  listNativeProjects?: () => Promise<ClientWorkspaceSnapshot["projects"] | undefined>;
  readWorkspaceSnapshot?: (
    environment: NodeJS.ProcessEnv,
    nativeProjects?: ClientWorkspaceSnapshot["projects"],
  ) => Promise<ClientWorkspaceSnapshot>;
}

const WINDOWS_OR_UNC_PATH = /^(?:\/?[a-z]:[\\/]|\\\\|\/\/|\/mnt\/[a-z](?:\/|$))/iu;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Host-filesystem equality so case-sensitive volumes keep distinct directories distinct. */
function isSameHostDirectory(left: string | undefined, right: string): boolean {
  if (!left) return false;
  return path.relative(path.resolve(left), path.resolve(right)) === "";
}

function projectPathKey(directory: string): string {
  if (WINDOWS_OR_UNC_PATH.test(directory)) {
    return desktopProjectPathKey(directory);
  }
  const resolved = path.resolve(directory);
  if (process.platform === "win32") {
    return desktopProjectPathKey(resolved);
  }
  const normalized = resolved.replaceAll("\\", "/");
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") || "/" : normalized;
}

function projectsOwningPath(
  projects: readonly ClientWorkspaceSnapshot["projects"][number][],
  directory: string,
): ClientWorkspaceSnapshot["projects"] {
  const key = projectPathKey(directory);
  return projects.filter((project) =>
    project.rootPaths.some((root) => projectPathKey(root) === key),
  );
}

/**
 * Resolves the native project ID a delegated child Thread should inherit from its parent.
 *
 * When the child owner's native project catalog (`project/list`) is available, it is the
 * authoritative source for both existence validation and destination-root matching, while
 * `readNativeWorkspaceSnapshot` supplies migrated Desktop assignments and projectless markers.
 * A child follows its parent's project across directories (such as worktrees or external checkouts)
 * unless its working directory is an exact registered root of a different project. A failed
 * catalog read omits the project ID rather than guessing from stale or partial local state.
 */
export async function resolveDelegatedProjectId(
  input: ResolveDelegatedProjectIdInput,
): Promise<string | undefined> {
  if (isSyntheticOrigin(input.parentThreadId)) return undefined;
  const explicitProjectId = nonEmptyString(input.parent.projectId);
  const sameDirectory = isSameHostDirectory(input.parent.cwd, input.selectedCwd);
  const readSnapshot = input.readWorkspaceSnapshot ?? readNativeWorkspaceSnapshot;

  let nativeProjects: ClientWorkspaceSnapshot["projects"] | undefined;
  if (input.listNativeProjects) {
    try {
      nativeProjects = await input.listNativeProjects();
    } catch {
      return undefined;
    }
  }

  if (nativeProjects !== undefined) {
    const nativeIds = new Set(nativeProjects.map((project) => project.id));
    let parentProjectId: string | undefined;
    if (explicitProjectId) {
      // A persisted parent project ID confirmed absent from the child owner's catalog was deleted.
      if (!nativeIds.has(explicitProjectId)) return undefined;
      parentProjectId = explicitProjectId;
    } else {
      const snapshot = await readSnapshot(input.environment, nativeProjects).catch(() => null);
      parentProjectId = snapshot?.assignments[input.parentThreadId];
      if (
        !parentProjectId &&
        snapshot &&
        !input.parent.projectless &&
        !snapshot.projectless.includes(input.parentThreadId) &&
        input.parent.cwd
      ) {
        const matched = projectsOwningPath(nativeProjects, input.parent.cwd);
        if (matched.length === 1) parentProjectId = matched[0]?.id;
      }
    }
    if (!parentProjectId) return undefined;

    if (!sameDirectory) {
      const childMatches = projectsOwningPath(nativeProjects, input.selectedCwd);
      if (childMatches.length > 0 && !childMatches.some((p) => p.id === parentProjectId)) {
        return undefined;
      }
    }
    return parentProjectId;
  }

  // When official `project/list` is unsupported (older Codex) or not yet initialized, do not
  // infer new native IDs from legacy state; preserve an explicit parent project ID unless
  // Desktop's fallback catalog assigns the child's directory to a different project.
  if (!explicitProjectId) return undefined;
  if (sameDirectory) return explicitProjectId;

  const fallback = await readSnapshot(input.environment).catch(() => null);
  if (!fallback) return undefined;
  const childMatches = projectsOwningPath(fallback.projects, input.selectedCwd);
  if (childMatches.length > 0 && !childMatches.some((p) => p.id === explicitProjectId)) {
    return undefined;
  }
  return explicitProjectId;
}
