/** Shell overlay hosting Create Group, Rename Group, and Dissolve Group confirmation modals. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { AgentRole, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, PropsLocale, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Checkbox, Input, Modal, Tag, Toast } from "@deepseek-ai/dsh-client-ui-primitives";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { GroupEditorModal } from "./GroupEditorModal.tsx";
import { GroupTemplateSaveModal } from "./GroupTemplateSaveModal.tsx";
import overlayCss from "./GroupOverlays.module.css";
import { useImeGuard } from "./ime-guard.ts";
import type { GroupStore, GroupStoreState } from "./store.ts";

interface GroupOverlaySnapshot {
  readonly createModalOpen: boolean;
  readonly createSeed: GroupStoreState["createSeed"];
  readonly templateSave: GroupStoreState["templateSave"];
  readonly renameRoom: GroupRoom | undefined;
  readonly deleteRoom: GroupRoom | undefined;
  readonly rooms: readonly GroupRoom[];
  readonly hideToastSeq: number | null;
  readonly noticeToast: GroupStoreState["noticeToast"];
}

export interface DissolveArchiveCandidate {
  readonly threadId: SessionId;
  readonly memberName: string;
  readonly threadTitle: string;
  readonly createdByRoom: boolean;
  readonly isFormer: boolean;
  readonly sharedWithOtherRoom: boolean;
  readonly statusKnown: boolean;
  readonly running: boolean;
  readonly defaultSelected: boolean;
}

export interface DissolveArchiveCandidatesResult {
  readonly candidates: readonly DissolveArchiveCandidate[];
  readonly remoteExcludedCount: number;
}

function isRemoteProjectedThreadId(threadId: string): boolean {
  return threadId.startsWith("web-remote:");
}

/**
 * Resolve local, unarchived member threads eligible for archival when dissolving
 * a group room. Only current room-created threads whose summary confirms they are
 * idle and not shared with another active room are checked by default; pre-existing
 * threads, historical reset threads (whose per-thread origin is not stored on the
 * seat), and threads whose running status has not loaded yet remain unchecked.
 */
export function collectDissolveArchiveCandidates(
  room: GroupRoom,
  allRooms: readonly GroupRoom[],
  archivedSessionIds: readonly SessionId[],
  sessionsById: SessionListState["byId"],
): DissolveArchiveCandidatesResult {
  const archivedSet = new Set<string>(archivedSessionIds);
  const sharedThreadIds = new Set<string>();
  for (const other of allRooms) {
    if (other.roomId === room.roomId) continue;
    for (const member of other.members) {
      if (member.status === "removed") continue;
      sharedThreadIds.add(member.threadId);
    }
  }

  const roomIsRemote = room.remote !== undefined;
  const seen = new Set<string>();
  const candidates: DissolveArchiveCandidate[] = [];
  let remoteExcludedCount = 0;

  for (const member of room.members) {
    const isRemote =
      roomIsRemote ||
      member.hostId !== undefined ||
      member.remote !== undefined ||
      isRemoteProjectedThreadId(member.threadId);
    if (isRemote) {
      if (member.status !== "removed") remoteExcludedCount += 1;
      continue;
    }

    const pushCandidate = (threadId: string, isFormer: boolean): void => {
      if (
        !threadId ||
        isRemoteProjectedThreadId(threadId) ||
        seen.has(threadId) ||
        archivedSet.has(threadId)
      ) {
        return;
      }
      seen.add(threadId);
      const sid = threadId as SessionId;
      const summary = sessionsById[sid];
      const statusKnown = summary !== undefined;
      const running = summary?.running === true;
      const sharedWithOtherRoom = sharedThreadIds.has(threadId);
      // `member.threadCreatedByRoom` only describes the seat's current thread; never apply it
      // to `formerThreadIds`, which may contain a pre-existing standalone thread before a reset.
      const createdByRoom = !isFormer && member.threadCreatedByRoom === true;
      const rawTitle = summary?.displayTitle?.trim();
      const threadTitle = rawTitle && rawTitle.length > 0 ? rawTitle : member.displayName;
      candidates.push({
        threadId: sid,
        memberName: member.displayName,
        threadTitle,
        createdByRoom,
        isFormer,
        sharedWithOtherRoom,
        statusKnown,
        running,
        defaultSelected: createdByRoom && statusKnown && !running && !sharedWithOtherRoom,
      });
    };

    pushCandidate(member.threadId, false);
    for (const formerId of member.formerThreadIds ?? []) {
      pushCandidate(formerId, true);
    }
  }

  return { candidates, remoteExcludedCount };
}

export interface DissolveArchiveOutcome {
  readonly archivedCount: number;
  readonly deletedCount: number;
  readonly failedNames: readonly string[];
}

export function formatDissolveArchiveNotice(
  outcome: DissolveArchiveOutcome,
  t: TranslateNS<"codexhostGroups">,
): string | null {
  const { archivedCount, deletedCount, failedNames } = outcome;
  if (failedNames.length > 0) {
    const names = failedNames.join(", ");
    if (deletedCount > 0) {
      return t("delete.noticePartialFailedWithDeleted", {
        archived: archivedCount,
        deleted: deletedCount,
        failed: failedNames.length,
        names,
      });
    }
    return t("delete.noticePartialFailed", {
      archived: archivedCount,
      failed: failedNames.length,
      names,
    });
  }
  if (archivedCount > 0 && deletedCount > 0) {
    return t("delete.noticeArchivedAndDeleted", {
      archived: archivedCount,
      deleted: deletedCount,
    });
  }
  if (archivedCount > 0) {
    return t("delete.noticeArchived", { count: archivedCount });
  }
  if (deletedCount > 0) {
    return t("delete.noticeDeleted", { count: deletedCount });
  }
  return null;
}

const PARTIAL_FAILURE_NOTICE_HOLD_MS = 8000;
const EMPTY_ARCHIVE_INFO: DissolveArchiveCandidatesResult = {
  candidates: [],
  remoteExcludedCount: 0,
};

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
  readonly archiveSession?:
    | ((sessionId: SessionId, options?: { readonly stopActivity?: boolean }) => Promise<void>)
    | undefined;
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
  archiveSession,
  t,
}: GroupOverlaysFace & PropsLocale<"codexhostGroups">): ReactNode {
  const subscribeGroupStore = useCallback(
    (fn: () => void) => groupStore.store.subscribe(fn),
    [groupStore],
  );
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => workspacesList.subscribe(fn),
    [workspacesList],
  );
  const getWorkspacesSnapshot = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);
  const subscribeSessions = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessionsSnapshot = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);
  const overlaySnapshotRef = useRef<GroupOverlaySnapshot | null>(null);
  const getOverlaySnapshot = useCallback((): GroupOverlaySnapshot => {
    const raw = groupStore.store.getSnapshot();
    const renameRoom =
      raw.renameRoomId === null ? undefined : raw.rooms.find((r) => r.roomId === raw.renameRoomId);
    const deleteRoom =
      raw.deleteRoomId === null ? undefined : raw.rooms.find((r) => r.roomId === raw.deleteRoomId);
    const prev = overlaySnapshotRef.current;
    if (
      prev !== null &&
      prev.createModalOpen === raw.createModalOpen &&
      prev.createSeed === raw.createSeed &&
      prev.templateSave === raw.templateSave &&
      prev.renameRoom === renameRoom &&
      prev.deleteRoom === deleteRoom &&
      prev.rooms === raw.rooms &&
      prev.hideToastSeq === raw.hideToastSeq &&
      prev.noticeToast === raw.noticeToast
    ) {
      return prev;
    }
    const next: GroupOverlaySnapshot = {
      createModalOpen: raw.createModalOpen,
      createSeed: raw.createSeed,
      templateSave: raw.templateSave,
      renameRoom,
      deleteRoom,
      rooms: raw.rooms,
      hideToastSeq: raw.hideToastSeq,
      noticeToast: raw.noticeToast,
    };
    overlaySnapshotRef.current = next;
    return next;
  }, [groupStore]);

  const state = useSyncExternalStore(subscribeGroupStore, getOverlaySnapshot, getOverlaySnapshot);
  const workspacesSnapshot = useSyncExternalStore(
    subscribeWorkspaces,
    getWorkspacesSnapshot,
    getWorkspacesSnapshot,
  );
  const sessionsSnapshot = useSyncExternalStore(
    subscribeSessions,
    getSessionsSnapshot,
    getSessionsSnapshot,
  );
  const { renameRoom, deleteRoom, templateSave } = state;

  const [renameDraft, setRenameDraft] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deletePhase, setDeletePhase] = useState<"idle" | "dissolving" | "archiving">("idle");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [pendingDeleteRoom, setPendingDeleteRoom] = useState<GroupRoom | null>(null);
  const [pendingArchiveSnapshot, setPendingArchiveSnapshot] =
    useState<DissolveArchiveCandidatesResult | null>(null);
  const [selectedArchiveIds, setSelectedArchiveIds] = useState<ReadonlySet<SessionId>>(
    () => new Set(),
  );
  const deleteAttemptRef = useRef(0);
  const renameIme = useImeGuard(renameRoom?.roomId ?? null);

  const activeDeleteRoom = deleteRoom ?? pendingDeleteRoom ?? undefined;

  const dissolveArchiveInfo = useMemo<DissolveArchiveCandidatesResult>(() => {
    if (!deleteRoom || archiveSession === undefined) {
      return pendingArchiveSnapshot ?? EMPTY_ARCHIVE_INFO;
    }
    return collectDissolveArchiveCandidates(
      deleteRoom,
      state.rooms,
      workspacesSnapshot.archivedSessionIds,
      sessionsSnapshot.byId,
    );
  }, [
    deleteRoom,
    archiveSession,
    pendingArchiveSnapshot,
    state.rooms,
    workspacesSnapshot.archivedSessionIds,
    sessionsSnapshot.byId,
  ]);

  useEffect(() => {
    if (templateSave !== null && !state.rooms.some((room) => room.roomId === templateSave.roomId)) {
      groupStore.closeTemplateSaveModal();
    }
  }, [groupStore, state.rooms, templateSave]);

  useEffect(() => {
    if (renameRoom) {
      setRenameDraft(renameRoom.title);
      setRenameError(null);
      setRenaming(false);
    }
  }, [renameRoom?.roomId, renameRoom?.title]);

  useEffect(() => {
    if (deleteRoom) {
      deleteAttemptRef.current += 1;
      setPendingDeleteRoom(null);
      setPendingArchiveSnapshot(null);
      setDeleteError(null);
      setDeleting(false);
      setDeletePhase("idle");
      if (archiveSession !== undefined) {
        const initial = collectDissolveArchiveCandidates(
          deleteRoom,
          groupStore.store.getSnapshot().rooms,
          workspacesList.getSnapshot().archivedSessionIds,
          sessionsList.getSnapshot().byId,
        );
        setSelectedArchiveIds(
          new Set(
            initial.candidates
              .filter((candidate) => candidate.defaultSelected)
              .map((candidate) => candidate.threadId),
          ),
        );
        if (loadSessionSummary !== undefined) {
          const missingIds = initial.candidates
            .filter((candidate) => !candidate.statusKnown)
            .map((candidate) => candidate.threadId);
          if (missingIds.length > 0) {
            void Promise.allSettled(missingIds.map((id) => loadSessionSummary(id)));
          }
        }
      } else {
        setSelectedArchiveIds(new Set());
      }
    }
  }, [
    deleteRoom?.roomId,
    archiveSession,
    loadSessionSummary,
    groupStore,
    workspacesList,
    sessionsList,
  ]);

  const activeSelectedCandidates = useMemo(
    () =>
      dissolveArchiveInfo.candidates.filter((candidate) =>
        selectedArchiveIds.has(candidate.threadId),
      ),
    [dissolveArchiveInfo.candidates, selectedArchiveIds],
  );

  const toggleArchiveId = (threadId: SessionId): void => {
    setSelectedArchiveIds((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  };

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

  useEffect(() => {
    return () => {
      groupStore.setDeleteArchiving(false);
    };
  }, [groupStore]);

  const confirmDelete = async (): Promise<void> => {
    if (!deleteRoom || deleting) return;
    const room = deleteRoom;
    const roomId = room.roomId;
    const attempt = ++deleteAttemptRef.current;
    const targets = archiveSession !== undefined ? [...activeSelectedCandidates] : [];
    const archiveSnapshot = dissolveArchiveInfo;
    setPendingDeleteRoom(room);
    setPendingArchiveSnapshot(archiveSnapshot);
    if (targets.length > 0) {
      groupStore.setDeleteArchiving(true);
    }
    setDeleting(true);
    setDeletePhase("dissolving");
    setDeleteError(null);
    try {
      await groupStore.deleteRoom(roomId);
      let archivedCount = 0;
      let deletedCount = 0;
      const failedNames: string[] = [];
      if (archiveSession !== undefined && targets.length > 0) {
        const alreadyArchived = new Set<string>(workspacesList.getSnapshot().archivedSessionIds);
        const pendingTargets = targets.filter(
          (candidate) => !alreadyArchived.has(candidate.threadId),
        );
        if (pendingTargets.length > 0) {
          if (deleteAttemptRef.current === attempt) setDeletePhase("archiving");
          const results = await Promise.allSettled(
            pendingTargets.map(async (candidate) => {
              const latestSummary = sessionsList.getSnapshot().byId[candidate.threadId];
              await archiveSession(candidate.threadId, {
                stopActivity:
                  candidate.running ||
                  latestSummary === undefined ||
                  latestSummary.running === true,
              });
              const wasArchived = workspacesList
                .getSnapshot()
                .archivedSessionIds.includes(candidate.threadId);
              return wasArchived ? ("archived" as const) : ("deleted" as const);
            }),
          );
          results.forEach((result, index) => {
            const candidate = pendingTargets[index]!;
            if (result.status === "fulfilled") {
              if (result.value === "archived") archivedCount += 1;
              else deletedCount += 1;
            } else {
              const label =
                candidate.threadTitle !== candidate.memberName
                  ? `${candidate.memberName} (${candidate.threadTitle})`
                  : candidate.memberName;
              failedNames.push(label);
            }
          });
        }
      }
      if (groupStore.store.getSnapshot().deleteRoomId === roomId) {
        groupStore.closeDeleteModal();
      }
      const notice = formatDissolveArchiveNotice({ archivedCount, deletedCount, failedNames }, t);
      if (notice !== null) {
        groupStore.showNotice(
          notice,
          failedNames.length > 0 ? { holdMs: PARTIAL_FAILURE_NOTICE_HOLD_MS } : undefined,
        );
      }
    } catch (err: unknown) {
      if (
        deleteAttemptRef.current === attempt &&
        groupStore.store.getSnapshot().deleteRoomId === roomId
      ) {
        setDeleteError(
          t("delete.failed", { message: err instanceof Error ? err.message : String(err) }),
        );
      }
    } finally {
      if (deleteAttemptRef.current === attempt) {
        groupStore.setDeleteArchiving(false);
        setPendingDeleteRoom(null);
        setPendingArchiveSnapshot(null);
        setDeleting(false);
        setDeletePhase("idle");
      }
    }
  };

  return (
    <>
      <GroupEditorModal
        open={state.createModalOpen}
        mode="create"
        createSeed={state.createSeed}
        rolesStore={rolesStore}
        loadRoles={loadRoles}
        harnessCatalog={harnessCatalog}
        workspacesList={workspacesList}
        sessionsList={sessionsList}
        searchSessions={searchSessions}
        loadSessionSummary={loadSessionSummary}
        loadMoreSessions={loadMoreSessions}
        onCreateRoom={async (input, options) => {
          const room = await groupStore.createRoom(input);
          const memory = options?.initialMemory;
          if (memory !== undefined && memory.trim().length > 0) {
            try {
              await groupStore.updateMemory({ roomId: room.roomId, content: memory });
            } catch {
              groupStore.showNotice(t("template.memoryWriteFailed"));
            }
          }
          return room;
        }}
        onClose={() => groupStore.closeCreateModal()}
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
              disabled={renaming}
              onClick={() => groupStore.closeRenameModal()}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={renaming || renameDraft.trim() === ""}
              onClick={() => void confirmRename()}
            >
              {t("rename.save")}
            </Button>
          </>
        }
      >
        <div className={overlayCss.renameField}>
          <Input
            type="text"
            className={overlayCss.renameInput}
            data-modal-autofocus
            aria-label={t("rename.label")}
            placeholder={t("rename.placeholder")}
            value={renameDraft}
            disabled={renaming}
            invalid={renameError !== null}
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
            <div className={overlayCss.errorText} role="alert">
              {renameError}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        open={activeDeleteRoom !== undefined}
        onClose={() => {
          if (!deleting) groupStore.closeDeleteModal();
        }}
        title={activeDeleteRoom ? t("delete.title", { title: activeDeleteRoom.title }) : ""}
        description={t("delete.description")}
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              disabled={deleting}
              onClick={() => groupStore.closeDeleteModal()}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={deleting}
              className={overlayCss.dangerConfirmBtn}
              onClick={() => void confirmDelete()}
            >
              {deleting
                ? deletePhase === "archiving"
                  ? t("delete.archiving")
                  : t("delete.pending")
                : activeSelectedCandidates.length > 0
                  ? t("delete.confirmWithArchive", { count: activeSelectedCandidates.length })
                  : t("delete.confirm")}
            </Button>
          </>
        }
      >
        <div className={overlayCss.deleteBody}>
          {archiveSession !== undefined && dissolveArchiveInfo.candidates.length > 0 && (
            <div className={overlayCss.archiveBox}>
              <div className={overlayCss.archiveHeader}>
                <span className={overlayCss.archiveHeading}>
                  {t("delete.archiveHeading", {
                    selected: activeSelectedCandidates.length,
                    total: dissolveArchiveInfo.candidates.length,
                  })}
                </span>
                <div className={overlayCss.quickActions}>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={deleting}
                    onClick={() =>
                      setSelectedArchiveIds(
                        new Set(dissolveArchiveInfo.candidates.map((c) => c.threadId)),
                      )
                    }
                    className={`${overlayCss.quickActionBtn} ${overlayCss.quickActionBtnPrimary}`}
                  >
                    {t("delete.archiveSelectAll")}
                  </Button>
                  {dissolveArchiveInfo.candidates.some((c) => c.defaultSelected) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={deleting}
                      onClick={() =>
                        setSelectedArchiveIds(
                          new Set(
                            dissolveArchiveInfo.candidates
                              .filter((c) => c.defaultSelected)
                              .map((c) => c.threadId),
                          ),
                        )
                      }
                      className={overlayCss.quickActionBtn}
                    >
                      {t("delete.archiveSelectRoomCreated")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={deleting}
                    onClick={() => setSelectedArchiveIds(new Set())}
                    className={overlayCss.quickActionBtn}
                  >
                    {t("delete.archiveClear")}
                  </Button>
                </div>
              </div>
              <div className={overlayCss.candidateList}>
                {dissolveArchiveInfo.candidates.map((candidate) => {
                  const checked = selectedArchiveIds.has(candidate.threadId);
                  const rowLabel =
                    candidate.threadTitle !== candidate.memberName
                      ? `${candidate.memberName} · ${candidate.threadTitle}`
                      : candidate.memberName;
                  return (
                    <div
                      key={candidate.threadId}
                      className={
                        checked
                          ? `${overlayCss.candidateRow} ${overlayCss.candidateRowSelected}`
                          : overlayCss.candidateRow
                      }
                    >
                      <div className={overlayCss.candidateLabel}>
                        <Checkbox
                          checked={checked}
                          disabled={deleting}
                          onChange={() => toggleArchiveId(candidate.threadId)}
                          label={rowLabel}
                          title={rowLabel}
                        />
                      </div>
                      <div className={overlayCss.candidateBadges}>
                        <Tag tone={candidate.createdByRoom ? "neutral" : "warning"}>
                          {candidate.isFormer
                            ? t("delete.badgeFormer")
                            : candidate.createdByRoom
                              ? t("delete.badgeRoomCreated")
                              : t("delete.badgePreExisting")}
                        </Tag>
                        {candidate.sharedWithOtherRoom && (
                          <Tag tone="warning">{t("delete.badgeShared")}</Tag>
                        )}
                        {candidate.running ? (
                          <Tag tone="danger">{t("delete.badgeRunning")}</Tag>
                        ) : (
                          !candidate.statusKnown && (
                            <Tag tone="warning">{t("delete.badgeStatusUnknown")}</Tag>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {archiveSession !== undefined && dissolveArchiveInfo.remoteExcludedCount > 0 && (
            <div className={overlayCss.remoteHint}>
              {t("delete.remoteExcluded", { count: dissolveArchiveInfo.remoteExcludedCount })}
            </div>
          )}
          {deleting && deletePhase === "archiving" && (
            <div className={overlayCss.archivingStatus} role="status" aria-live="polite">
              {t("delete.archiving")}
            </div>
          )}
          {deleteError !== null && (
            <div className={overlayCss.errorText} role="alert">
              {deleteError}
            </div>
          )}
        </div>
      </Modal>
      <GroupTemplateSaveModal
        room={
          templateSave === null
            ? undefined
            : state.rooms.find((room) => room.roomId === templateSave.roomId)
        }
        initialMemory={templateSave?.memory ?? ""}
        memberConfig={templateSave?.memberConfig}
        configFailed={templateSave?.configFailed}
        onClose={() => groupStore.closeTemplateSaveModal()}
        onSaved={(name) => {
          groupStore.closeTemplateSaveModal();
          groupStore.showNotice(t("template.savedNamed", { name }));
        }}
        t={t}
      />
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
          holdMs={state.noticeToast.holdMs}
          onDone={() => groupStore.clearNotice(state.noticeToast?.seq)}
        />
      )}
    </>
  );
}
