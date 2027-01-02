import { useRef, useState } from "react";
import {
  Button,
  IconFolderOpenOutlineRegular,
  MenuItemButton,
  Modal,
  SelectField,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { HostObservable, InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { shallowEqual } from "@deepseek-ai/dsh-client-store";
import type { SessionMenuItemProps } from "../contract/slots.ts";
import css from "../rows/WorkspaceBrowser.module.css";
import {
  currentProjectWorkspaceId,
  localProjectWorkspaces,
  ProjectMoveError,
  projectMoveTargets,
  sessionHasThreadTreeParent,
  type ProjectMoveOutcome,
} from "./project-move.ts";

export interface ThreadProjectMoveRequest {
  sessionId: SessionId;
}

export interface ThreadProjectMenuInjected {
  hooks: {
    nativeThreads: HostObservable<ReadonlySet<SessionId>>;
    projectWorkspace: HostObservable<WorkspaceSnapshot>;
    projectSessions: HostObservable<SessionListState>;
    movingProjectSessions: HostObservable<ReadonlySet<SessionId>>;
  };
  requestMove: (request: ThreadProjectMoveRequest) => void;
}

export function MoveThreadProjectMenuItem(props: SessionMenuItemProps<ThreadProjectMenuInjected>) {
  const {
    sessionId,
    useMenuOpenState,
    useNativeThreads,
    useProjectWorkspace,
    useProjectSessions,
    useMovingProjectSessions,
    requestMove,
    t,
  } = props;
  const [, setMenuOpen] = useMenuOpenState();
  const nativeThread = useNativeThreads((threads) => threads.has(sessionId));
  // Same parent check as submit: a delegated child whose parent is not loaded
  // still has threadTreeParent, even though the row is shown as a root.
  const treeChild = useProjectSessions((snapshot) =>
    sessionHasThreadTreeParent(snapshot.byId[sessionId]?.projectionValues),
  );
  const available = useProjectWorkspace(
    (snapshot) =>
      !snapshot.archivedSessionIds.includes(sessionId) &&
      projectMoveTargets(snapshot, sessionId).size > 0,
  );
  const moving = useMovingProjectSessions((ids) => ids.has(sessionId));
  if (!nativeThread || treeChild || !available) return null;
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
  move: (sessionId: SessionId, workspaceId: WorkspaceId) => Promise<ProjectMoveOutcome>;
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
  const [failed, setFailed] = useState<{
    stage: ProjectMoveError["stage"];
    message: string;
  }>();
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
    setFailed(undefined);
    try {
      if ((await move(sessionId, target)) !== "skipped") dismiss();
    } catch (error) {
      setFailed(
        error instanceof ProjectMoveError
          ? { stage: error.stage, message: error.message }
          : {
              stage: "assign",
              message: error instanceof Error ? error.message : String(error),
            },
      );
    } finally {
      pending.current = false;
      setMoving(false);
    }
  };
  return (
    <Modal
      phoneSidebar
      open
      dismissible={!busy}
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
          setFailed(undefined);
        }}
      />
      {failed && (
        <div className={css.renameError} role="alert">
          {failed.stage === "unavailable"
            ? t("project.unavailable")
            : failed.stage === "section"
              ? t("project.sectionLeaveFailed", { message: failed.message })
              : t("project.moveFailed", { message: failed.message })}
        </div>
      )}
    </Modal>
  );
}
