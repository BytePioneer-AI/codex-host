import { useRef, useState } from "react";
import {
  Button,
  IconFolderCloseRegular,
  MenuItemButton,
  Modal,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { HostObservable, InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionMenuItemProps } from "../contract/slots.ts";
import css from "../rows/WorkspaceBrowser.module.css";

export interface WorkspaceMoveMenuInjected {
  hooks: {
    movableWorkspaceThreads: HostObservable<ReadonlySet<SessionId>>;
    moveWorkspaces: HostObservable<WorkspaceSnapshot>;
  };
  requestWorkspaceMove: (sessionId: SessionId) => void;
}

export function MoveSessionWorkspaceMenuItem({
  sessionId,
  threadTreeChild,
  useMovableWorkspaceThreads,
  useMoveWorkspaces,
  useMenuOpenState,
  requestWorkspaceMove,
  t,
}: SessionMenuItemProps<WorkspaceMoveMenuInjected>) {
  const eligible = useMovableWorkspaceThreads((ids) => ids.has(sessionId));
  const available = useMoveWorkspaces((snapshot) =>
    snapshot.items.some((item) => !item.remote && item.projectId),
  );
  const [, setOpen] = useMenuOpenState();
  if (!eligible || !available || threadTreeChild) return null;
  return (
    <MenuItemButton
      icon={<IconFolderCloseRegular />}
      onSelect={() => {
        setOpen(false);
        requestWorkspaceMove(sessionId);
      }}
    >
      {t("menu.moveToWorkspace")}
    </MenuItemButton>
  );
}

export interface WorkspaceMoveDialogInjected {
  hooks: {
    workspaceMoveRequest: HostObservable<SessionId | null>;
    moveWorkspaces: HostObservable<WorkspaceSnapshot>;
    movableWorkspaceThreads: HostObservable<ReadonlySet<SessionId>>;
  };
  dismissWorkspaceMove: () => void;
  moveSessionToWorkspace: (sessionId: SessionId, workspaceId: WorkspaceId | null) => Promise<void>;
}

type Props = PropsLocale<"workspace"> & InjectFace<WorkspaceMoveDialogInjected>;
export function MoveSessionWorkspaceDialog({ useWorkspaceMoveRequest, ...props }: Props) {
  const sessionId = useWorkspaceMoveRequest((value) => value);
  return sessionId ? <MoveForm key={sessionId} sessionId={sessionId} {...props} /> : null;
}

function MoveForm({
  sessionId,
  useMoveWorkspaces,
  useMovableWorkspaceThreads,
  dismissWorkspaceMove,
  moveSessionToWorkspace,
  t,
}: Omit<Props, "useWorkspaceMoveRequest"> & { sessionId: SessionId }) {
  const snapshot = useMoveWorkspaces((value) => value);
  const eligible = useMovableWorkspaceThreads((ids) => ids.has(sessionId));
  const current =
    snapshot.items.find((item) => item.sessionIds.includes(sessionId))?.workspaceId ?? "";
  const [target, setTarget] = useState<WorkspaceId | "">(current);
  const [moving, setMoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const available =
    target === "" ||
    snapshot.items.some((item) => item.workspaceId === target && !item.remote && item.projectId);
  const close = () => {
    if (!pending.current) dismissWorkspaceMove();
  };
  return (
    <Modal
      phoneSidebar
      open
      title={t("menu.moveToWorkspace")}
      closeLabel={t("close")}
      onClose={close}
      footer={
        <>
          <Button variant="outline" disabled={moving} onClick={close}>
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={moving || target === current || !eligible || !available}
            onClick={() => {
              if (pending.current) return;
              pending.current = true;
              setMoving(true);
              setFailed(false);
              void moveSessionToWorkspace(sessionId, target || null)
                .then(dismissWorkspaceMove)
                .catch(() => setFailed(true))
                .finally(() => {
                  pending.current = false;
                  setMoving(false);
                });
            }}
          >
            {moving ? t("workspaceMove.moving") : t("section.move")}
          </Button>
        </>
      }
    >
      <select
        className={css.renameInput}
        aria-label={t("workspaceMove.destination")}
        value={target}
        disabled={moving}
        data-modal-autofocus
        onChange={(event) => setTarget(event.target.value as WorkspaceId | "")}
      >
        <option value="">{t("workspaceMove.ungrouped")}</option>
        {snapshot.items
          .filter((item) => !item.remote && item.projectId)
          .map((item) => (
            <option key={item.workspaceId} value={item.workspaceId}>
              {item.title}
            </option>
          ))}
      </select>
      <p>{t("workspaceMove.directoryUnchanged")}</p>
      {failed && (
        <div className={css.renameError} role="alert">
          {t("workspaceMove.failed")}
        </div>
      )}
    </Modal>
  );
}
