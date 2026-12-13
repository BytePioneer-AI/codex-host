/**
 * Modal shown when starting a new conversation inside a Group Chat whose `defaultCwd`
 * is not registered as a Workspace on its owning host (or a projectless remote room).
 * Never silently falls back to an unrelated Workspace.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Modal, SelectField } from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import css from "./StartGroupSessionModal.module.css";

const PROJECTLESS_OPTION_VALUE = "__codexhost_projectless__";

export interface StartGroupSessionModalProps extends PropsLocale<"codexhostGroups"> {
  readonly room: GroupRoom | undefined;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly onStartInWorkspace: (roomId: string, workspaceId: WorkspaceId | null) => void;
  readonly onRegisterWorkspace?: ((room: GroupRoom) => Promise<WorkspaceId>) | undefined;
  readonly onClose: () => void;
}

export function StartGroupSessionModal({
  room,
  workspacesList,
  onStartInWorkspace,
  onRegisterWorkspace,
  onClose,
  t,
}: StartGroupSessionModalProps): ReactNode {
  if (room === undefined) return null;
  return (
    <StartGroupSessionModalBody
      key={room.roomId}
      room={room}
      workspacesList={workspacesList}
      onStartInWorkspace={onStartInWorkspace}
      onRegisterWorkspace={onRegisterWorkspace}
      onClose={onClose}
      t={t}
    />
  );
}

function StartGroupSessionModalBody({
  room,
  workspacesList,
  onStartInWorkspace,
  onRegisterWorkspace,
  onClose,
  t,
}: Omit<StartGroupSessionModalProps, "room"> & { readonly room: GroupRoom }): ReactNode {
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => workspacesList.subscribe(fn),
    [workspacesList],
  );
  const getWorkspaces = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);
  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces);

  const remoteHostId = room.remote?.hostId;
  const hasUnregisteredCwd =
    room.projectlessWorkspace === undefined &&
    room.defaultCwd.trim().length > 0 &&
    onRegisterWorkspace !== undefined;

  const hostWorkspaces = useMemo(
    () =>
      workspaces.items.filter((item) => {
        if (remoteHostId !== undefined) {
          return (
            item.remote?.hostId === remoteHostId &&
            item.remote.fallback !== true &&
            Boolean(item.path)
          );
        }
        return (
          !item.remote && !String(item.workspaceId).startsWith("web-remote:") && Boolean(item.path)
        );
      }),
    [workspaces.items, remoteHostId],
  );

  const canProjectless = remoteHostId === undefined && workspaces.canStartProjectless === true;
  const options = useMemo(() => {
    const items = hostWorkspaces.map((ws) => {
      const cwd = ws.path ?? "";
      const label = ws.title || workspaceTitleOf(cwd) || cwd;
      return {
        value: String(ws.workspaceId),
        label,
        ...(cwd && cwd !== label ? { description: cwd } : {}),
      };
    });
    if (canProjectless) {
      items.push({
        value: PROJECTLESS_OPTION_VALUE,
        label: t("startSessionModal.noWorkspaceOption"),
        description: t("startSessionModal.noWorkspaceDesc"),
      });
    }
    return items;
  }, [hostWorkspaces, canProjectless, t]);

  const [selectedValue, setSelectedValue] = useState<string>(() => options[0]?.value ?? "");
  const [registering, setRegistering] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (selectedValue !== "" && options.some((opt) => opt.value === selectedValue)) return;
    setSelectedValue(options[0]?.value ?? "");
  }, [options, selectedValue]);

  const handleRegisterAndStart = async (): Promise<void> => {
    if (!onRegisterWorkspace || registering) return;
    setRegistering(true);
    setError(null);
    try {
      const workspaceId = await onRegisterWorkspace(room);
      onClose();
      onStartInWorkspace(room.roomId, workspaceId);
    } catch (err: unknown) {
      setError(
        t("startSessionModal.registerFailed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setRegistering(false);
    }
  };

  const handleStartSelected = (): void => {
    if (selectedValue === "" || registering) return;
    const workspaceId =
      selectedValue === PROJECTLESS_OPTION_VALUE ? null : (selectedValue as WorkspaceId);
    onClose();
    onStartInWorkspace(room.roomId, workspaceId);
  };

  const description = hasUnregisteredCwd
    ? room.remote !== undefined
      ? t("startSessionModal.remoteUnregisteredDesc", {
          title: room.title,
          host: room.remote.displayName,
          path: room.defaultCwd,
        })
      : t("startSessionModal.unregisteredDesc", {
          title: room.title,
          path: room.defaultCwd,
        })
    : t("startSessionModal.pickWorkspaceDesc", { title: room.title });

  return (
    <Modal
      phoneSidebar
      open
      title={t("startSessionModal.title")}
      closeLabel={t("close")}
      onClose={() => {
        if (!registering) onClose();
      }}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={registering} onClick={onClose}>
            {t("cancel")}
          </Button>
          {options.length > 0 && (
            <Button
              variant={hasUnregisteredCwd ? "outline" : "primary"}
              size="sm"
              disabled={registering || selectedValue === ""}
              data-start-group-session-selected=""
              onClick={handleStartSelected}
            >
              {t("startSessionModal.startInSelected")}
            </Button>
          )}
          {hasUnregisteredCwd && (
            <Button
              variant="primary"
              size="sm"
              disabled={registering}
              data-start-group-session-register=""
              onClick={() => void handleRegisterAndStart()}
            >
              {registering ? t("startSessionModal.adding") : t("startSessionModal.addAndStart")}
            </Button>
          )}
        </>
      }
    >
      <div className={css.form} data-start-group-session-modal={room.roomId}>
        <p className={css.description}>{description}</p>
        {options.length > 0 ? (
          <div className={css.field}>
            <span className={css.label}>
              {hasUnregisteredCwd
                ? t("startSessionModal.workspaceLabel")
                : t("startSessionModal.workspaceLabelOnly")}
            </span>
            <SelectField
              ariaLabel={t("startSessionModal.workspaceLabelOnly")}
              value={selectedValue}
              placeholder={t("startSessionModal.workspacePlaceholder")}
              disabled={registering}
              options={options}
              onChange={(next) => {
                setSelectedValue(next);
                setError(null);
              }}
            />
          </div>
        ) : (
          !hasUnregisteredCwd && (
            <p className={css.emptyHint}>{t("startSessionModal.noWorkspacesAvailable")}</p>
          )
        )}
        {error !== null && (
          <div className={css.error} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
