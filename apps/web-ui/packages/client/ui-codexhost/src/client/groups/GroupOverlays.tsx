/** Shell overlay hosting Create Group, Rename Group, and Dissolve Group confirmation modals. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { AgentRole, GroupCreateMemberInput, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Modal, Toast } from "@deepseek-ai/dsh-client-ui-primitives";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { AddSessionToGroupModal } from "./AddSessionToGroupModal.tsx";
import { GroupEditorModal } from "./GroupEditorModal.tsx";
import { StartGroupSessionModal } from "./StartGroupSessionModal.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import type { GroupStore, GroupStoreState } from "./store.ts";

interface GroupOverlaySnapshot {
  readonly createModalOpen: boolean;
  readonly createModalDefaultCwd: string | null;
  readonly createModalHostId: string | null;
  readonly createModalInitialSessionId: SessionId | null;
  readonly startConversationRoom: GroupRoom | undefined;
  readonly addMemberRoom: GroupRoom | undefined;
  readonly addSessionToGroupId: SessionId | null;
  readonly renameRoom: GroupRoom | undefined;
  readonly deleteRoom: GroupRoom | undefined;
  readonly hideToastSeq: number | null;
  readonly noticeToast: GroupStoreState["noticeToast"];
}

export interface GroupOverlaysFace {
  readonly groupStore: GroupStore;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly searchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
        hostId?: string,
      ) => Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]>)
    | undefined;
  readonly loadSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly loadMoreSessions?: (() => Promise<void>) | undefined;
  readonly startGroupConversationInWorkspace?:
    ((roomId: string, workspaceId: WorkspaceId | null) => void) | undefined;
  readonly registerWorkspaceForGroup?: ((room: GroupRoom) => Promise<WorkspaceId>) | undefined;
}

export function GroupOverlays({
  groupStore,
  rolesStore,
  loadRoles,
  harnessCatalog,
  workspacesList,
  sessionsList,
  searchSessions,
  loadSessionSummary,
  loadMoreSessions,
  startGroupConversationInWorkspace,
  registerWorkspaceForGroup,
  t,
}: GroupOverlaysFace & PropsLocale<"codexhostGroups">): ReactNode {
  const subscribeGroupStore = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const overlaySnapshotRef = useRef<GroupOverlaySnapshot | null>(null);
  const getOverlaySnapshot = useCallback((): GroupOverlaySnapshot => {
    const raw = groupStore.store.getSnapshot();
    const startConversationRoom =
      raw.startConversationRoomId === null
        ? undefined
        : raw.rooms.find((r) => r.roomId === raw.startConversationRoomId);
    const addMemberRoom =
      raw.addMemberRoomId === null
        ? undefined
        : raw.rooms.find((r) => r.roomId === raw.addMemberRoomId);
    const renameRoom =
      raw.renameRoomId === null ? undefined : raw.rooms.find((r) => r.roomId === raw.renameRoomId);
    const deleteRoom =
      raw.deleteRoomId === null ? undefined : raw.rooms.find((r) => r.roomId === raw.deleteRoomId);
    const prev = overlaySnapshotRef.current;
    if (
      prev !== null &&
      prev.createModalOpen === raw.createModalOpen &&
      prev.createModalDefaultCwd === raw.createModalDefaultCwd &&
      prev.createModalHostId === raw.createModalHostId &&
      prev.createModalInitialSessionId === raw.createModalInitialSessionId &&
      prev.startConversationRoom === startConversationRoom &&
      prev.addMemberRoom === addMemberRoom &&
      prev.addSessionToGroupId === raw.addSessionToGroupId &&
      prev.renameRoom === renameRoom &&
      prev.deleteRoom === deleteRoom &&
      prev.hideToastSeq === raw.hideToastSeq &&
      prev.noticeToast === raw.noticeToast
    ) {
      return prev;
    }
    const next: GroupOverlaySnapshot = {
      createModalOpen: raw.createModalOpen,
      createModalDefaultCwd: raw.createModalDefaultCwd,
      createModalHostId: raw.createModalHostId,
      createModalInitialSessionId: raw.createModalInitialSessionId,
      startConversationRoom,
      addMemberRoom,
      addSessionToGroupId: raw.addSessionToGroupId,
      renameRoom,
      deleteRoom,
      hideToastSeq: raw.hideToastSeq,
      noticeToast: raw.noticeToast,
    };
    overlaySnapshotRef.current = next;
    return next;
  }, [groupStore]);

  const state = useSyncExternalStore(subscribeGroupStore, getOverlaySnapshot, getOverlaySnapshot);
  const { startConversationRoom, addMemberRoom, renameRoom, deleteRoom } = state;

  const [renameDraft, setRenameDraft] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const renameIme = useImeGuard(renameRoom?.roomId ?? null);

  useEffect(() => {
    if (renameRoom) {
      setRenameDraft(renameRoom.title);
      setRenameError(null);
      setRenaming(false);
    }
  }, [renameRoom?.roomId, renameRoom?.title]);

  useEffect(() => {
    if (deleteRoom) {
      setDeleteError(null);
      setDeleting(false);
    }
  }, [deleteRoom?.roomId]);

  const confirmRename = async (): Promise<void> => {
    if (!renameRoom || renaming) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    setRenaming(true);
    setRenameError(null);
    try {
      await groupStore.updateRoom({ roomId: renameRoom.roomId, title: trimmed });
      groupStore.closeRenameModal();
    } catch (err: unknown) {
      setRenameError(
        t("rename.failed", { message: err instanceof Error ? err.message : String(err) }),
      );
    } finally {
      setRenaming(false);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteRoom || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await groupStore.deleteRoom(deleteRoom.roomId);
      groupStore.closeDeleteModal();
    } catch (err: unknown) {
      setDeleteError(
        t("delete.failed", { message: err instanceof Error ? err.message : String(err) }),
      );
    } finally {
      setDeleting(false);
    }
  };

  const handleOverlayAddMembers = useCallback(
    async (
      entries: ReadonlyArray<{ readonly key: string; readonly input: GroupCreateMemberInput }>,
      onMemberAdded: (key: string) => void,
    ): Promise<void> => {
      if (!addMemberRoom) return;
      const currentRoomId = addMemberRoom.roomId;
      let addedAny = false;
      try {
        for (const entry of entries) {
          await groupStore.addMember({
            roomId: currentRoomId,
            member: entry.input,
          });
          addedAny = true;
          onMemberAdded(entry.key);
        }
      } finally {
        if (addedAny) {
          const cache = getRoomMemberConfigCache(groupStore);
          cache.invalidate(currentRoomId);
          cache.prefetch(currentRoomId);
        }
      }
    },
    [addMemberRoom, groupStore],
  );

  return (
    <>
      <GroupEditorModal
        open={state.createModalOpen}
        mode="create"
        initialDefaultCwd={state.createModalDefaultCwd ?? undefined}
        initialHostId={state.createModalHostId ?? undefined}
        initialSessionId={state.createModalInitialSessionId ?? undefined}
        rolesStore={rolesStore}
        loadRoles={loadRoles}
        harnessCatalog={harnessCatalog}
        workspacesList={workspacesList}
        sessionsList={sessionsList}
        searchSessions={searchSessions}
        loadSessionSummary={loadSessionSummary}
        loadMoreSessions={loadMoreSessions}
        onCreateRoom={(input) => groupStore.createRoom(input)}
        onClose={() => groupStore.closeCreateModal()}
        t={t}
      />

      {startGroupConversationInWorkspace !== undefined && (
        <StartGroupSessionModal
          room={startConversationRoom}
          workspacesList={workspacesList}
          onStartInWorkspace={startGroupConversationInWorkspace}
          onRegisterWorkspace={registerWorkspaceForGroup}
          onClose={() => groupStore.closeStartConversationModal()}
          t={t}
        />
      )}

      <GroupEditorModal
        open={addMemberRoom !== undefined}
        mode="add-member"
        existingRoom={addMemberRoom}
        rolesStore={rolesStore}
        loadRoles={loadRoles}
        harnessCatalog={harnessCatalog}
        workspacesList={workspacesList}
        sessionsList={sessionsList}
        searchSessions={searchSessions}
        loadSessionSummary={loadSessionSummary}
        loadMoreSessions={loadMoreSessions}
        onAddMembers={handleOverlayAddMembers}
        onClose={() => groupStore.closeAddMemberModal()}
        t={t}
      />

      <AddSessionToGroupModal
        sessionId={state.addSessionToGroupId}
        groupStore={groupStore}
        sessionsList={sessionsList}
        workspacesList={workspacesList}
        onClose={() => groupStore.closeAddSessionToGroupModal()}
        t={t}
      />

      <Modal
        open={renameRoom !== undefined}
        onClose={() => {
          if (!renaming) groupStore.closeRenameModal();
        }}
        title={t("rename.title")}
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={renaming}
              onClick={() => groupStore.closeRenameModal()}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={renaming || renameDraft.trim() === ""}
              onClick={() => void confirmRename()}
            >
              {t("rename.save")}
            </Button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <input
            type="text"
            data-modal-autofocus
            aria-label={t("rename.label")}
            placeholder={t("rename.placeholder")}
            value={renameDraft}
            disabled={renaming}
            style={{
              width: "100%",
              height: 36,
              padding: "0 11px",
              boxSizing: "border-box",
              borderRadius: 10,
              border: "0.5px solid var(--dsw-alias-border-l2)",
              background: "var(--dsw-alias-bg-layer-2)",
              color: "var(--dsw-alias-label-primary)",
              fontSize: 13.5,
            }}
            onChange={(e) => {
              setRenameDraft(e.target.value);
              setRenameError(null);
            }}
            onCompositionStart={renameIme.onCompositionStart}
            onCompositionEnd={renameIme.onCompositionEnd}
            onBlur={renameIme.onBlur}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !renameIme.isComposing(e)) {
                e.preventDefault();
                void confirmRename();
              }
            }}
          />
          {renameError !== null && (
            <div
              style={{ fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}
              role="alert"
            >
              {renameError}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={deleteRoom !== undefined}
        onClose={() => {
          if (!deleting) groupStore.closeDeleteModal();
        }}
        title={deleteRoom ? t("delete.title", { title: deleteRoom.title }) : ""}
        description={t("delete.description")}
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={() => groupStore.closeDeleteModal()}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={deleting}
              style={{
                background: "var(--dsw-alias-state-error-primary)",
                borderColor: "var(--dsw-alias-state-error-primary)",
              }}
              onClick={() => void confirmDelete()}
            >
              {deleting ? t("delete.pending") : t("delete.confirm")}
            </Button>
          </>
        }
      >
        {deleteError !== null && (
          <div style={{ fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }} role="alert">
            {deleteError}
          </div>
        )}
      </Modal>
      {state.hideToastSeq !== null && (
        <Toast
          key={state.hideToastSeq}
          text={t("section.hiddenToast")}
          holdMs={5500}
          actions={[
            {
              label: t("section.hiddenToastUndo"),
              onClick: () => groupStore.setShowInSidebar(true),
            },
          ]}
          onDone={() => groupStore.clearHideToast()}
        />
      )}
      {state.noticeToast !== null && (
        <Toast
          key={`notice-${String(state.noticeToast.seq)}`}
          text={state.noticeToast.text}
          onDone={() => groupStore.clearNotice(state.noticeToast?.seq)}
        />
      )}
    </>
  );
}
