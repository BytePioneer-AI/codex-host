/**
 * Sidebar actions bridging Projects, 1:1 Sessions, and Group Chats:
 * - Project row hover button to create a Group Chat prefilled with that Project's cwd
 * - Session "..." menu item + modal to attach an existing local or remote Session to a Group Chat
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { hostThreadIdSchema, type GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconUsersOutlineRegular,
  MenuItemButton,
  Modal,
  SelectField,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { normalizeWorkspacePathKey, workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { isRemoteGroupPeerOffline, remoteSessionHostIdOf } from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import type { GroupStore } from "./store.ts";
import css from "./AddSessionToGroupModal.module.css";

function isRemoteHostOnlineInWorkspaces(
  hostId: string,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
): boolean {
  if (workspaces === undefined) return true;
  const hostWorkspaces = workspaces.items.filter((item) => item.remote?.hostId === hostId);
  if (hostWorkspaces.length === 0) return true;
  return hostWorkspaces.some((item) => item.remote?.state === "connected");
}

export function eligibleRoomsForSession(
  rooms: readonly GroupRoom[],
  sessionId: SessionId,
  sessionCwd: string | undefined,
  sessionHostId?: string | undefined,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
): GroupRoom[] {
  const normalizedSessionCwd = normalizeWorkspacePathKey(sessionCwd);
  const remoteHostOnline =
    sessionHostId === undefined ? true : isRemoteHostOnlineInWorkspaces(sessionHostId, workspaces);
  const candidates = rooms.filter((room) => {
    if (
      room.members.some(
        (member) => member.status !== "removed" && member.threadId === String(sessionId),
      )
    ) {
      return false;
    }
    if (sessionHostId === undefined) {
      return room.remote === undefined;
    }
    if (!remoteHostOnline) return false;
    if (room.remote !== undefined) {
      return room.remote.hostId === sessionHostId && !isRemoteGroupPeerOffline(room, workspaces);
    }
    // Local rooms accept remote peer sessions as cross-host mixed members.
    return true;
  });
  return candidates.sort((left, right) => {
    if (sessionHostId !== undefined) {
      const leftSameHost = left.remote?.hostId === sessionHostId;
      const rightSameHost = right.remote?.hostId === sessionHostId;
      if (leftSameHost !== rightSameHost) return leftSameHost ? -1 : 1;
    }
    const leftSameCwd =
      normalizedSessionCwd !== null &&
      left.projectlessWorkspace === undefined &&
      normalizeWorkspacePathKey(left.defaultCwd) === normalizedSessionCwd;
    const rightSameCwd =
      normalizedSessionCwd !== null &&
      right.projectlessWorkspace === undefined &&
      normalizeWorkspacePathKey(right.defaultCwd) === normalizedSessionCwd;
    if (leftSameCwd !== rightSameCwd) return leftSameCwd ? -1 : 1;
    return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  });
}

export interface AddSessionToGroupMenuFace {
  readonly groupStore: GroupStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
}

/** Session "..." menu item to join an existing Session into a local Group Chat without moving its Project. */
export function AddSessionToGroupMenuItem({
  sessionId,
  useMenuOpenState,
  groupStore,
  sessionsList,
  workspacesList,
  t,
}: PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  AddSessionToGroupMenuFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const [, setMenuOpen] = useMenuOpenState();
  const subscribeMeta = useCallback(
    (fn: () => void) => groupStore.sidebarMeta.subscribe(fn),
    [groupStore],
  );
  const getMeta = useCallback(() => groupStore.sidebarMeta.getSnapshot(), [groupStore]);
  const subscribeSessions = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessions = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => workspacesList.subscribe(fn),
    [workspacesList],
  );
  const getWorkspaces = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);

  const meta = useSyncExternalStore(subscribeMeta, getMeta, getMeta);
  const sessions = useSyncExternalStore(subscribeSessions, getSessions, getSessions);
  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces);

  if (!meta.showInSidebar) return null;
  const sid = String(sessionId);
  if (sid.startsWith("web-remote:draft-") || sid.startsWith("draft-")) return null;
  if (workspaces.archivedSessionIds.includes(sessionId)) return null;
  const summary = sessions.byId[sessionId];
  if (!summary || summary.blank || summary.origin === "subagent") return null;
  const sessionHostId = summary.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(sid);
  const eligible = eligibleRoomsForSession(
    meta.rooms,
    sessionId,
    summary.cwd,
    sessionHostId,
    workspaces,
  );
  if (eligible.length === 0) return null;

  return (
    <MenuItemButton
      icon={<IconUsersOutlineRegular size={15} />}
      onSelect={() => {
        setMenuOpen(false);
        groupStore.openAddSessionToGroupModal(sessionId);
      }}
    >
      {t("sessionMenu.addToGroup")}
    </MenuItemButton>
  );
}

/** Session "..." menu item to create a new Group Chat pre-populated with this Session. */
export function CreateGroupFromSessionMenuItem({
  sessionId,
  useMenuOpenState,
  groupStore,
  sessionsList,
  workspacesList,
  t,
}: PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  AddSessionToGroupMenuFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const [, setMenuOpen] = useMenuOpenState();
  const subscribeMeta = useCallback(
    (fn: () => void) => groupStore.sidebarMeta.subscribe(fn),
    [groupStore],
  );
  const getMeta = useCallback(() => groupStore.sidebarMeta.getSnapshot(), [groupStore]);
  const subscribeSessions = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessions = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => workspacesList.subscribe(fn),
    [workspacesList],
  );
  const getWorkspaces = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);

  const meta = useSyncExternalStore(subscribeMeta, getMeta, getMeta);
  const sessions = useSyncExternalStore(subscribeSessions, getSessions, getSessions);
  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces);

  if (!meta.showInSidebar) return null;
  const sid = String(sessionId);
  if (sid.startsWith("web-remote:draft-") || sid.startsWith("draft-")) return null;
  if (workspaces.archivedSessionIds.includes(sessionId)) return null;
  const summary = sessions.byId[sessionId];
  if (!summary || summary.blank || summary.origin === "subagent") return null;
  const sessionHostId = summary.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(sid);
  if (sessionHostId !== undefined && !isRemoteHostOnlineInWorkspaces(sessionHostId, workspaces)) {
    return null;
  }

  return (
    <MenuItemButton
      icon={<IconUsersOutlineRegular size={15} />}
      onSelect={() => {
        setMenuOpen(false);
        groupStore.openCreateModal({
          ...(sessionHostId !== undefined ? { hostId: sessionHostId } : {}),
          ...(summary.cwd ? { defaultCwd: summary.cwd } : {}),
          initialSessionId: sessionId,
        });
      }}
    >
      {t("sessionMenu.newGroup")}
    </MenuItemButton>
  );
}

export interface AddSessionToGroupModalProps extends PropsLocale<"codexhostGroups"> {
  readonly sessionId: SessionId | null;
  readonly groupStore: GroupStore;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly workspacesList?: HostObservable<WorkspaceSnapshot> | undefined;
  readonly onClose: () => void;
}

export function AddSessionToGroupModal({
  sessionId,
  groupStore,
  sessionsList,
  workspacesList,
  onClose,
  t,
}: AddSessionToGroupModalProps): ReactNode {
  if (sessionId === null) return null;
  return (
    <AddSessionToGroupModalBody
      key={sessionId}
      sessionId={sessionId}
      groupStore={groupStore}
      sessionsList={sessionsList}
      workspacesList={workspacesList}
      onClose={onClose}
      t={t}
    />
  );
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_WORKSPACES: Pick<WorkspaceSnapshot, "items"> = { items: [] };

function AddSessionToGroupModalBody({
  sessionId,
  groupStore,
  sessionsList,
  workspacesList,
  onClose,
  t,
}: Omit<AddSessionToGroupModalProps, "sessionId"> & { readonly sessionId: SessionId }): ReactNode {
  const subscribeMeta = useCallback(
    (fn: () => void) => groupStore.sidebarMeta.subscribe(fn),
    [groupStore],
  );
  const getMeta = useCallback(() => groupStore.sidebarMeta.getSnapshot(), [groupStore]);
  const subscribeSessions = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessions = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => (workspacesList ? workspacesList.subscribe(fn) : NOOP_SUBSCRIBE()),
    [workspacesList],
  );
  const getWorkspaces = useCallback(
    () => (workspacesList ? workspacesList.getSnapshot() : EMPTY_WORKSPACES),
    [workspacesList],
  );

  const meta = useSyncExternalStore(subscribeMeta, getMeta, getMeta);
  const sessions = useSyncExternalStore(subscribeSessions, getSessions, getSessions);
  const workspaces = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces);
  const summary = sessions.byId[sessionId];
  const sessionHostId =
    summary?.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(String(sessionId));
  const eligibleRooms = useMemo(
    () =>
      eligibleRoomsForSession(
        meta.rooms,
        sessionId,
        summary?.cwd,
        sessionHostId,
        workspacesList ? workspaces : undefined,
      ),
    [meta.rooms, sessionId, summary?.cwd, sessionHostId, workspacesList, workspaces],
  );

  const defaultDisplayName = useMemo(() => {
    const raw =
      summary?.displayTitle?.trim() ||
      summary?.title?.trim() ||
      summary?.projectionValues?.harnessIdentity?.name?.trim() ||
      "";
    return raw.slice(0, 60);
  }, [summary]);

  const [selectedRoomId, setSelectedRoomId] = useState<string>(
    () => eligibleRooms[0]?.roomId ?? "",
  );
  const [displayName, setDisplayName] = useState<string>(() => defaultDisplayName);
  const [includeRecentHistory, setIncludeRecentHistory] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const ime = useImeGuard(sessionId);

  useEffect(() => {
    if (selectedRoomId && eligibleRooms.some((room) => room.roomId === selectedRoomId)) {
      return;
    }
    setSelectedRoomId(eligibleRooms[0]?.roomId ?? "");
  }, [eligibleRooms, selectedRoomId]);

  const targetRoom = eligibleRooms.find((room) => room.roomId === selectedRoomId);
  const roomOptions = useMemo(
    () =>
      eligibleRooms.map((room) => {
        const wsLabel =
          room.projectlessWorkspace === undefined && room.defaultCwd
            ? workspaceTitleOf(room.defaultCwd) || room.defaultCwd
            : undefined;
        let description: string | undefined;
        if (room.remote !== undefined) {
          description = wsLabel
            ? t("addToGroup.remoteRoomDesc", {
                host: room.remote.displayName,
                workspace: wsLabel,
              })
            : room.remote.displayName;
        } else if (sessionHostId !== undefined) {
          description = wsLabel
            ? t("addToGroup.localMixedRoomDesc", { workspace: wsLabel })
            : t("addToGroup.localMixedRoomOnly");
        } else {
          description = wsLabel;
        }
        return {
          value: room.roomId,
          label: room.title,
          description,
        };
      }),
    [eligibleRooms, sessionHostId, t],
  );

  const canSubmit = !submitting && targetRoom !== undefined;

  const submit = async (): Promise<void> => {
    if (pendingRef.current || !targetRoom) return;
    pendingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const sid = String(sessionId);
      const trimmedName = displayName.trim();
      await groupStore.addMember({
        roomId: targetRoom.roomId,
        member: {
          kind: "existing",
          threadId: hostThreadIdSchema.parse(sid),
          ...(trimmedName.length > 0 ? { displayName: trimmedName } : {}),
          includeRecentHistory,
        },
      });
      const cache = getRoomMemberConfigCache(groupStore);
      cache.invalidate(targetRoom.roomId);
      cache.prefetch(targetRoom.roomId);
      groupStore.showNotice(t("addToGroup.success", { title: targetRoom.title }));
      onClose();
    } catch (err: unknown) {
      setError(
        t("addToGroup.failed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      pendingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal
      phoneSidebar
      open
      title={t("addToGroup.title")}
      closeLabel={t("close")}
      onClose={() => {
        if (!submitting) onClose();
      }}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={submitting} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            {t("addToGroup.confirm")}
          </Button>
        </>
      }
    >
      <div className={css.form}>
        <div className={css.field}>
          <span className={css.label}>{t("addToGroup.room")}</span>
          <SelectField
            ariaLabel={t("addToGroup.room")}
            value={selectedRoomId}
            placeholder={t("addToGroup.roomPlaceholder")}
            disabled={submitting || roomOptions.length === 0}
            autoFocus
            options={roomOptions}
            onChange={(next) => {
              setSelectedRoomId(next);
              setError(null);
            }}
          />
        </div>
        <div className={css.field}>
          <label className={css.label} htmlFor="ch-add-to-group-name">
            {t("addToGroup.displayName")}
          </label>
          <input
            id="ch-add-to-group-name"
            type="text"
            className={css.input}
            value={displayName}
            placeholder={t("addToGroup.displayNamePlaceholder")}
            disabled={submitting}
            onChange={(event) => {
              setDisplayName(event.target.value);
              setError(null);
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !ime.isComposing(event) && canSubmit) {
                event.preventDefault();
                void submit();
              }
            }}
          />
        </div>
        <div className={css.toggleRow}>
          <div className={css.toggleCopy}>
            <span className={css.toggleTitle}>{t("addToGroup.includeHistory")}</span>
            <span className={css.toggleHint}>{t("addToGroup.includeHistoryHint")}</span>
          </div>
          <Switch
            checked={includeRecentHistory}
            disabled={submitting}
            label={t("addToGroup.includeHistory")}
            onChange={setIncludeRecentHistory}
          />
        </div>
        {error !== null && (
          <div className={css.error} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
