import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  WorkspaceId,
  WorkspaceThreadSection,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";

/**
 * Local Codex projects a Thread can join. Only Workspaces backed by a native
 * project accept a move: the Host records it as the Thread's `projectId`,
 * which every Harness shares, and remote or Web-only folders have none.
 */
export function localProjectWorkspaces(items: readonly WorkspaceView[]): readonly WorkspaceView[] {
  return items.filter((item) => item.projectId !== undefined && item.remote === undefined);
}

export interface ProjectPlacement {
  readonly items: readonly WorkspaceView[];
  readonly threadSections?: readonly WorkspaceThreadSection[];
}

/**
 * Host-recorded delegation parent, even when that parent row is not loaded.
 * Display-tree depth is not enough: an orphaned child is shown as a root row.
 */
export function sessionHasThreadTreeParent(
  projectionValues: { readonly threadTreeParent?: string | null } | null | undefined,
): boolean {
  return (projectionValues?.threadTreeParent ?? null) !== null;
}

/** The Codex section listing the Session; it lists its Threads ahead of their project. */
export function sessionThreadSectionId(
  placement: ProjectPlacement,
  sessionId: SessionId,
): string | undefined {
  return placement.threadSections?.find((section) => section.threadIds.includes(sessionId))?.id;
}

/** The local project currently listing the Session, if any. */
export function currentProjectWorkspaceId(
  placement: ProjectPlacement,
  sessionId: SessionId,
): WorkspaceId | undefined {
  if (sessionThreadSectionId(placement, sessionId) !== undefined) return undefined;
  return localProjectWorkspaces(placement.items).find((item) => item.sessionIds.includes(sessionId))
    ?.workspaceId;
}

/** Whether `workspaceId` is a local project other than the one listing the Session. */
export function canMoveSessionToProject(
  placement: ProjectPlacement,
  sessionId: SessionId,
  workspaceId: WorkspaceId,
): boolean {
  return (
    localProjectWorkspaces(placement.items).some((item) => item.workspaceId === workspaceId) &&
    currentProjectWorkspaceId(placement, sessionId) !== workspaceId
  );
}

/** Every local project that accepts the Session, from its Host membership. */
export function projectMoveTargets(
  placement: ProjectPlacement,
  sessionId: SessionId,
): ReadonlySet<WorkspaceId> {
  const current = currentProjectWorkspaceId(placement, sessionId);
  return new Set(
    localProjectWorkspaces(placement.items)
      .map((item) => item.workspaceId)
      .filter((workspaceId) => workspaceId !== current),
  );
}

/**
 * `unavailable`: the Thread or project no longer qualifies; nothing was written.
 * `assign`: the project write failed; nothing changed.
 * `section`: the project changed but the Thread is still in its section, so it
 * keeps showing there; moving it again only repeats the idempotent project write.
 */
export class ProjectMoveError extends Error {
  constructor(
    readonly stage: "unavailable" | "assign" | "section",
    cause?: unknown,
  ) {
    super(cause instanceof Error ? cause.message : cause === undefined ? stage : String(cause));
  }
}

/** `sectionUnknown`: the project changed and the section write was sent but not confirmed. */
export type ProjectMoveOutcome = "moved" | "sectionUnknown" | "skipped";

export interface ProjectMoveCoordinator {
  readonly movingSessionIds: HostObservable<ReadonlySet<SessionId>>;
  isMoving(sessionId: SessionId): boolean;
  /** `skipped` when the Thread already has a move in flight; failures throw {@link ProjectMoveError}. */
  move(sessionId: SessionId, workspaceId: WorkspaceId): Promise<ProjectMoveOutcome>;
}

export interface ProjectMoveSteps {
  readonly placement: () => ProjectPlacement & {
    readonly archivedSessionIds: readonly SessionId[];
  };
  readonly assign: (sessionId: SessionId, workspaceId: WorkspaceId) => Promise<unknown>;
  readonly leaveSection?: (
    sessionId: SessionId,
    sectionId: string,
  ) => Promise<void | { status: "unknown" }>;
  /** Another write to the Thread's placement, such as a section move, is in flight. */
  readonly isBusy?: (sessionId: SessionId) => boolean;
  /** A delegated Thread follows its root, even when the root row is not loaded. */
  readonly isTreeChild?: (sessionId: SessionId) => boolean;
}

/**
 * One placement write per Thread at a time. Eligibility is checked again at
 * submit time, since another tab may have archived the Thread meanwhile; the
 * Workspace stream owns the resulting placement.
 */
export function createProjectMoveCoordinator(steps: ProjectMoveSteps): ProjectMoveCoordinator {
  const inFlight = new Set<SessionId>();
  const movingSessionIds = createSnapshotStore<ReadonlySet<SessionId>>(new Set());
  return {
    movingSessionIds,
    isMoving: (sessionId) => inFlight.has(sessionId),
    async move(sessionId, workspaceId) {
      if (inFlight.has(sessionId) || steps.isBusy?.(sessionId)) return "skipped";
      const placement = steps.placement();
      if (
        placement.archivedSessionIds.includes(sessionId) ||
        steps.isTreeChild?.(sessionId) ||
        !canMoveSessionToProject(placement, sessionId, workspaceId)
      )
        throw new ProjectMoveError("unavailable");
      const sectionId = sessionThreadSectionId(placement, sessionId);
      inFlight.add(sessionId);
      movingSessionIds.set(new Set(inFlight));
      try {
        try {
          await steps.assign(sessionId, workspaceId);
        } catch (error) {
          throw new ProjectMoveError("assign", error);
        }
        // A Codex section lists the Thread ahead of its project; take it out to show it there.
        if (sectionId === undefined || !steps.leaveSection) return "moved";
        try {
          const result = await steps.leaveSection(sessionId, sectionId);
          return result?.status === "unknown" ? "sectionUnknown" : "moved";
        } catch (error) {
          throw new ProjectMoveError("section", error);
        }
      } finally {
        inFlight.delete(sessionId);
        movingSessionIds.set(new Set(inFlight));
      }
    },
  };
}
