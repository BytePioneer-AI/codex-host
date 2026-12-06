import { useRef, useState } from "react";
import {
  Button,
  IconFolderOpenOutlineRegular,
  MenuItemButton,
  Modal,
  SelectField,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { HostObservable, InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
  WorkspaceThreadSection,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSnapshotStore, shallowEqual } from "@deepseek-ai/dsh-client-store";
import type { SessionMenuItemProps } from "../contract/slots.ts";
import css from "../rows/WorkspaceBrowser.module.css";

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

export interface ProjectMoveCoordinator {
  readonly movingSessionIds: HostObservable<ReadonlySet<SessionId>>;
  /** Resolves true once the Host confirmed the move; a repeat for an in-flight Session resolves false. */
  move(sessionId: SessionId, workspaceId: WorkspaceId): Promise<boolean>;
}

/** One project move per Session at a time; the Workspace stream owns the resulting placement. */
export function createProjectMoveCoordinator(
  execute: (sessionId: SessionId, workspaceId: WorkspaceId) => Promise<unknown>,
): ProjectMoveCoordinator {
  const inFlight = new Set<SessionId>();
  const movingSessionIds = createSnapshotStore<ReadonlySet<SessionId>>(new Set());
  return {
    movingSessionIds,
    async move(sessionId, workspaceId) {
      if (inFlight.has(sessionId)) return false;
      inFlight.add(sessionId);
      movingSessionIds.set(new Set(inFlight));
      try {
        await execute(sessionId, workspaceId);
        return true;
      } finally {
        inFlight.delete(sessionId);
        movingSessionIds.set(new Set(inFlight));
      }
    },
  };
}

export interface ThreadProjectMoveRequest {
  sessionId: SessionId;
}

export interface ThreadProjectMenuInjected {
  hooks: {
    nativeThreads: HostObservable<ReadonlySet<SessionId>>;
    projectWorkspace: HostObservable<WorkspaceSnapshot>;
    movingProjectSessions: HostObservable<ReadonlySet<SessionId>>;
  };
  requestMove: (request: ThreadProjectMoveRequest) => void;
}

export function MoveThreadProjectMenuItem(props: SessionMenuItemProps<ThreadProjectMenuInjected>) {
  const {
    sessionId,
    threadTreeChild,
    useMenuOpenState,
    useNativeThreads,
    useProjectWorkspace,
    useMovingProjectSessions,
    requestMove,
    t,
  } = props;
  const [, setMenuOpen] = useMenuOpenState();
  const nativeThread = useNativeThreads((threads) => threads.has(sessionId));
  // A display-tree descendant follows its root's project, as in Codex Desktop.
  const available = useProjectWorkspace(
    (snapshot) =>
      !snapshot.archivedSessionIds.includes(sessionId) &&
      localProjectWorkspaces(snapshot.items).some((item) =>
        canMoveSessionToProject(snapshot, sessionId, item.workspaceId),
      ),
  );
  const moving = useMovingProjectSessions((ids) => ids.has(sessionId));
  if (!nativeThread || threadTreeChild || !available) return null;
  return (
    <MenuItemButton
      icon={<IconFolderOpenOutlineRegular />}
      disabled={moving}
      onSelect={() => {
        if (moving) return;
        setMenuOpen(false);
        requestMove({ sessionId });
      }}
    >
      {t("menu.moveToProject")}
    </MenuItemButton>
  );
}

export interface ThreadProjectMoveInjected {
  hooks: {
    threadProjectMove: HostObservable<ThreadProjectMoveRequest | null>;
    projectWorkspace: HostObservable<WorkspaceSnapshot>;
    movingProjectSessions: HostObservable<ReadonlySet<SessionId>>;
  };
  dismiss: () => void;
  move: (sessionId: SessionId, workspaceId: WorkspaceId) => Promise<boolean>;
}

type MoveProps = PropsLocale<"workspace"> & InjectFace<ThreadProjectMoveInjected>;

export function MoveThreadProjectDialog({ useThreadProjectMove, ...props }: MoveProps) {
  const request = useThreadProjectMove((value) => value);
  return request ? <MoveProjectForm key={request.sessionId} request={request} {...props} /> : null;
}

function MoveProjectForm({
  request,
  useProjectWorkspace,
  useMovingProjectSessions,
  dismiss,
  move,
  t,
}: Omit<MoveProps, "useThreadProjectMove"> & { request: ThreadProjectMoveRequest }) {
  const { sessionId } = request;
  const projects = useProjectWorkspace(
    (snapshot) =>
      localProjectWorkspaces(snapshot.items).map((item) => ({
        value: item.workspaceId,
        label: item.title,
      })),
    (a, b) => a.length === b.length && a.every((item, i) => shallowEqual(item, b[i])),
  );
  const current = useProjectWorkspace((snapshot) => currentProjectWorkspaceId(snapshot, sessionId));
  const inFlight = useMovingProjectSessions((ids) => ids.has(sessionId));
  const [choice, setChoice] = useState<WorkspaceId>();
  const [moving, setMoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const busy = moving || inFlight;
  // A destination that disappears while the dialog is open falls back to no choice.
  const target = projects.some((project) => project.value === choice) ? choice : undefined;
  const canSubmit = !busy && target !== undefined && target !== current;
  const close = () => {
    if (!pending.current && !inFlight) dismiss();
  };
  const submit = async () => {
    if (pending.current || !canSubmit) return;
    pending.current = true;
    setMoving(true);
    setFailed(false);
    try {
      if (await move(sessionId, target)) dismiss();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setMoving(false);
    }
  };
  return (
    <Modal
      phoneSidebar
      open
      title={t("menu.moveToProject")}
      closeLabel={t("close")}
      onClose={close}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={close}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
            {t("section.move")}
          </Button>
        </>
      }
    >
      <SelectField
        ariaLabel={t("project.destination")}
        value={target ?? current ?? ""}
        placeholder={t("project.destination")}
        disabled={busy}
        autoFocus
        options={projects}
        onChange={(next) => {
          setChoice(next as WorkspaceId);
          setFailed(false);
        }}
      />
      {failed && (
        <div className={css.renameError} role="alert">
          {t("project.moveFailed")}
        </div>
      )}
    </Modal>
  );
}
