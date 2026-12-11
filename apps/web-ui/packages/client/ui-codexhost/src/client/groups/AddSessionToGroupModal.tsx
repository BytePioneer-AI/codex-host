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
  MenuItemButton,
  Modal,
  SelectField,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { normalizeWorkspacePathKey, workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { remoteSessionHostIdOf } from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import type { GroupStore } from "./store.ts";
import css from "./AddSessionToGroupModal.module.css";

function GroupUsersIcon({ size = 15 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="6" cy="5.5" r="2.2" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M2.2 12.6c.4-1.9 1.9-3.1 3.8-3.1s3.4 1.2 3.8 3.1"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <circle cx="11.2" cy="6.2" r="1.7" stroke="currentColor" strokeWidth="1.25" />
      <path
        d="M10.4 9.7c1.6.15 2.8 1.15 3.3 2.8"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  );
}

function eligibleRoomsForSession(
  rooms: readonly GroupRoom[],
  sessionId: SessionId,
  sessionCwd: string | undefined,
): GroupRoom[] {
  const normalizedSessionCwd = normalizeWorkspacePathKey(sessionCwd);
  const candidates = rooms.filter((room) => {
    if (room.remote !== undefined) return false;
    return !room.members.some(
      (member) => member.status !== "removed" && member.threadId === String(sessionId),
    );
  });
  return candidates.sort((left, right) => {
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
  const isRemote =
    (summary.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(sid)) !== undefined;
  if (isRemote) return null;
  const eligible = eligibleRoomsForSession(meta.rooms, sessionId, summary.cwd);
  if (eligible.length === 0) return null;

  return (
    <MenuItemButton
      icon={<GroupUsersIcon size={15} />}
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
  const isRemote =
    (summary.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(sid)) !== undefined;
  if (isRemote) return null;

  return (
    <MenuItemButton
      icon={<GroupUsersIcon size={15} />}
      onSelect={() => {
        setMenuOpen(false);
        groupStore.openCreateModal({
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
  readonly onClose: () => void;
}

export function AddSessionToGroupModal({
  sessionId,
  groupStore,
  sessionsList,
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
      onClose={onClose}
      t={t}
    />
  );
}

function AddSessionToGroupModalBody({
  sessionId,
  groupStore,
  sessionsList,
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

  const meta = useSyncExternalStore(subscribeMeta, getMeta, getMeta);
  const sessions = useSyncExternalStore(subscribeSessions, getSessions, getSessions);
  const summary = sessions.byId[sessionId];
  const eligibleRooms = useMemo(
    () => eligibleRoomsForSession(meta.rooms, sessionId, summary?.cwd),
    [meta.rooms, sessionId, summary?.cwd],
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
      eligibleRooms.map((room) => ({
        value: room.roomId,
        label: room.title,
        description:
          room.projectlessWorkspace === undefined && room.defaultCwd
            ? workspaceTitleOf(room.defaultCwd) || room.defaultCwd
            : undefined,
      })),
    [eligibleRooms],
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
