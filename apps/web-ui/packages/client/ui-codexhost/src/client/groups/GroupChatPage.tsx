/** Main-column Multi-Harness Group Chat panel (`GROUP_CHAT_PANEL_ID = "codexhost-group-chat"`). */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { AgentRole, GroupCreateMemberInput, GroupMessage } from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type {
  ISessions,
  SessionId,
  SessionListState,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconWarningOutlineRegular, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { deriveMemberRuntimeStatus, deriveRoomNeedsYou, visibleRoomMembers } from "./derive.ts";
import { GroupChatHeader } from "./GroupChatHeader.tsx";
import type {
  GroupMemberHandoffSubmitInput,
  GroupMemberHandoffSubmitResult,
} from "./GroupMemberHandoffModal.tsx";
import { GroupComposer, type GroupComposerSendPayload } from "./GroupComposer.tsx";
import { GroupEditorModal } from "./GroupEditorModal.tsx";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { GroupTimeline, type GroupOpenFileHandler } from "./GroupTimeline.tsx";
import {
  GroupLiveObserver,
  inspectSessionLatestTurn,
  type GroupLiveObserverTarget,
  type GroupLiveStopToken,
} from "./live-observer.ts";
import { GroupWidthControls } from "./GroupWidthControls.tsx";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatPageFace {
  readonly groupStore: GroupStore;
  readonly sessions?: ISessions | undefined;
  readonly panelInfo?: HostObservable<PanelInfo> | undefined;
  readonly groupPanelId?: MainPanelId | undefined;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly searchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
      ) => Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]>)
    | undefined;
  readonly loadSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly loadMoreSessions?: (() => Promise<void>) | undefined;
  readonly loadModelCatalog?: (() => Promise<ModelCatalog>) | undefined;
  readonly handoffMember?:
    ((input: GroupMemberHandoffSubmitInput) => Promise<GroupMemberHandoffSubmitResult>) | undefined;
  readonly supportsMemberSidebarVisibility?: boolean | undefined;
  readonly openFile?: GroupOpenFileHandler | undefined;
  readonly workspaceSidebarExpanded?: HostObservable<boolean> | undefined;
  readonly openWorkspaceSidebar?: ((mode?: "toggle" | "files") => Promise<void> | void) | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
}

export type GroupChatPageProps = GroupChatPageFace & PropsLocale<"codexhostGroups">;

const noopUnsubscribe = (): void => {};
const STOP_PENDING_TIMEOUT_MS = 8_000;

export function GroupChatPage({
  groupStore,
  sessions,
  panelInfo,
  groupPanelId,
  sessionsList,
  sessionStatus,
  workspacesList,
  rolesStore,
  loadRoles,
  harnessCatalog,
  searchSessions,
  loadSessionSummary,
  loadMoreSessions,
  loadModelCatalog,
  handoffMember,
  supportsMemberSidebarVisibility,
  openFile,
  workspaceSidebarExpanded,
  openWorkspaceSidebar,
  hideLocalFileActions,
  t,
}: GroupChatPageProps): ReactNode {
  const state = useSyncExternalStore(
    (fn) => groupStore.store.subscribe(fn),
    () => groupStore.store.getSnapshot(),
  );
  const sessionList = useSyncExternalStore(
    (fn) => sessionsList.subscribe(fn),
    () => sessionsList.getSnapshot(),
  );
  const sessionStatuses = useSyncExternalStore(
    (fn) => sessionStatus.subscribe(fn),
    () => sessionStatus.getSnapshot(),
  );
  const catalogState = useSyncExternalStore(
    (fn) => harnessCatalog.subscribe(fn),
    () => harnessCatalog.getSnapshot(),
  );
  const currentPanelId = useSyncExternalStore(
    (fn) => (panelInfo ? panelInfo.subscribe(fn) : noopUnsubscribe),
    () => (panelInfo ? panelInfo.getSnapshot().activePanelId : null),
  );
  const isWorkspaceSidebarExpanded = useSyncExternalStore(
    (fn) => (workspaceSidebarExpanded ? workspaceSidebarExpanded.subscribe(fn) : noopUnsubscribe),
    () => (workspaceSidebarExpanded ? workspaceSidebarExpanded.getSnapshot() : false),
  );
  const isPanelActive =
    panelInfo === undefined || groupPanelId === undefined || currentPanelId === groupPanelId;

  const liveObserver = useMemo(() => new GroupLiveObserver(sessions), [sessions]);
  useEffect(() => () => liveObserver.dispose(), [liveObserver]);
  const liveSnapshot = useSyncExternalStore(liveObserver.subscribe, liveObserver.getSnapshot);

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<GroupMessage | null>(null);
  const [followingTail, setFollowingTail] = useState(true);
  const [stoppingMemberIds, setStoppingMemberIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stoppingRoomId, setStoppingRoomId] = useState<string | null>(null);
  const stopRoomAttemptSeqRef = useRef(0);
  const stoppingTimersRef = useRef<Map<string, number>>(new Map());
  const stoppingThreadsRef = useRef<Map<string, string>>(new Map());
  const stoppingRequestSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRoomIdRef = useRef<string | null>(null);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);

  const activeRoomId = state.activeRoomId ?? state.rooms[0]?.roomId ?? null;
  mountedRoomIdRef.current = activeRoomId;
  const room =
    activeRoomId === null ? undefined : state.rooms.find((item) => item.roomId === activeRoomId);
  const messages = room === undefined ? [] : (state.messagesByRoom[room.roomId] ?? []);

  const liveTargets = useMemo<readonly GroupLiveObserverTarget[]>(() => {
    if (room === undefined) return [];
    const result: GroupLiveObserverTarget[] = [];
    for (const member of visibleRoomMembers(room)) {
      const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
      if (runtime.status === "running" || runtime.status === "needs-you") {
        result.push({
          member,
          status: runtime.status,
          ...(runtime.pendingKind !== undefined ? { pendingKind: runtime.pendingKind } : {}),
        });
      }
    }
    return result;
  }, [room, sessionList, sessionStatuses]);
  const latestLiveTargetsRef = useRef<readonly GroupLiveObserverTarget[]>(liveTargets);
  latestLiveTargetsRef.current = liveTargets;

  useEffect(() => {
    liveObserver.sync({
      active: isPanelActive && room !== undefined,
      roomId: room?.roomId ?? null,
      targets: liveTargets,
      messages,
    });
  }, [liveObserver, isPanelActive, room, liveTargets, messages]);

  useEffect(() => {
    void groupStore.loadRooms().catch(() => undefined);
  }, [groupStore]);

  const clearStoppingTimer = (memberId: string): void => {
    const timer = stoppingTimersRef.current.get(memberId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      stoppingTimersRef.current.delete(memberId);
    }
  };

  const clearAllStoppingTimers = (): void => {
    for (const timer of stoppingTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    stoppingTimersRef.current.clear();
    stoppingThreadsRef.current.clear();
    stoppingRequestSeqRef.current.clear();
  };

  useEffect(
    () => () => {
      mountedRoomIdRef.current = null;
      clearAllStoppingTimers();
    },
    [],
  );

  useEffect(() => {
    setReplyTarget(null);
    setAddMemberOpen(false);
    setFollowingTail(true);
    clearAllStoppingTimers();
    setStoppingMemberIds(new Set());
    if (activeRoomId !== null) {
      void groupStore.loadRoom(activeRoomId).catch(() => undefined);
    }
  }, [activeRoomId, groupStore]);

  useEffect(() => {
    if (stoppingMemberIds.size === 0) return;
    const activeThreadById = new Map(
      liveTargets.map((item) => [item.member.memberId, item.member.threadId]),
    );
    let changed = false;
    const next = new Set<string>();
    for (const id of stoppingMemberIds) {
      const activeThread = activeThreadById.get(id);
      const stoppingThread = stoppingThreadsRef.current.get(id);
      if (
        activeThread !== undefined &&
        (stoppingThread === undefined || activeThread === stoppingThread)
      ) {
        next.add(id);
      } else {
        clearStoppingTimer(id);
        stoppingThreadsRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) setStoppingMemberIds(next);
  }, [liveTargets, stoppingMemberIds]);

  const harnessLabelOf = (harnessId: string): string =>
    catalogState.value?.groups.find((g) => g.id === harnessId)?.name ??
    catalogState.value?.failures?.find((f) => f.id === harnessId)?.name ??
    catalogState.value?.notInstalled?.find((n) => n.id === harnessId)?.name ??
    harnessId;

  if (room === undefined) {
    const loading = state.listStatus === "idle" || state.listStatus === "loading";
    const listError = state.listStatus === "error" ? state.listError : null;
    return (
      <div className={css.page} data-group-chat-page="">
        <div className={css.centerState} role={listError === null ? undefined : "alert"}>
          {listError !== null ? (
            <>
              <IconWarningOutlineRegular size={18} />
              <span>{t("list.failed", { message: listError })}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void groupStore.refreshRooms().catch(() => undefined)}
              >
                {t("retry")}
              </Button>
            </>
          ) : loading ? (
            <>
              <StateDot state="ongoing" />
              <span>{t("loading")}</span>
            </>
          ) : (
            <>
              <h2 className={css.emptyTitle}>
                {t(activeRoomId === null ? "section.empty" : "notFound.title")}
              </h2>
              {activeRoomId !== null && <p className={css.emptyBody}>{t("notFound.body")}</p>}
              <button
                type="button"
                className={clsx(css.headerActionBtn, css.headerPrimaryBtn)}
                onClick={() => groupStore.openCreateModal()}
              >
                {t("section.new")}
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const hasMore = state.hasMoreByRoom[room.roomId] ?? false;
  const loadingRoom = state.loadingRoomId === room.roomId && messages.length === 0;
  const loadingOlder = state.loadingOlderRoomId === room.roomId;
  const timelineVisible = !(state.roomError !== null && messages.length === 0) && !loadingRoom;
  const liveEntries = liveSnapshot.roomId === room.roomId ? liveSnapshot.entries : [];
  const needsYouItems = deriveRoomNeedsYou(room, sessionList, sessionStatuses);
  const liveNeedsYouMemberIds = new Set(
    liveEntries
      .filter((entry) => entry.activity.phase === "needs-you")
      .map((entry) => entry.member.memberId),
  );
  const topNeedsYouItems =
    timelineVisible && followingTail
      ? needsYouItems.filter((item) => !liveNeedsYouMemberIds.has(item.member.memberId))
      : needsYouItems;

  const handleAddMembers = async (
    entries: ReadonlyArray<{ readonly key: string; readonly input: GroupCreateMemberInput }>,
    onMemberAdded: (key: string) => void,
  ): Promise<void> => {
    for (const entry of entries) {
      await groupStore.addMember({ roomId: room.roomId, member: entry.input });
      onMemberAdded(entry.key);
    }
  };

  const handleSend = async (payload: GroupComposerSendPayload): Promise<void> => {
    await groupStore.postMessage({
      roomId: room.roomId,
      content: payload.content,
      ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      ...(payload.replyToSeq === undefined ? {} : { replyToSeq: payload.replyToSeq }),
    });
  };

  const handleStopMember =
    sessions === undefined
      ? undefined
      : (
          memberId: string,
          threadId: string,
          preCapturedToken?: GroupLiveStopToken | null,
          expectedTurnKeyOverride?: string | null,
        ): void => {
          const roomAtStart = room.roomId;
          const stopGuard =
            preCapturedToken !== undefined
              ? preCapturedToken
              : liveObserver.getMemberStopToken(memberId, threadId);
          const expectedTurnKey = stopGuard?.turnKey ?? expectedTurnKeyOverride ?? null;
          const reqSeq = (stoppingRequestSeqRef.current.get(memberId) ?? 0) + 1;
          stoppingRequestSeqRef.current.set(memberId, reqSeq);
          stoppingThreadsRef.current.set(memberId, threadId);
          setStoppingMemberIds((prev) => {
            if (prev.has(memberId)) return prev;
            const next = new Set(prev);
            next.add(memberId);
            return next;
          });
          clearStoppingTimer(memberId);
          void (async () => {
            let accepted = false;
            try {
              const result = await sessions.using(
                threadId as SessionId,
                { source: "groupLivePreview" },
                (ref) => {
                  if (expectedTurnKey !== null) {
                    const latestTurn = inspectSessionLatestTurn(ref);
                    if (
                      latestTurn === null ||
                      latestTurn.closed ||
                      latestTurn.turnKey !== expectedTurnKey
                    ) {
                      return { ok: false as const };
                    }
                  }
                  return ref.binding.session.cancel();
                },
              );
              accepted = result.ok;
            } catch {
              accepted = false;
            }
            if (mountedRoomIdRef.current !== roomAtStart) return;
            if (stoppingRequestSeqRef.current.get(memberId) !== reqSeq) return;
            const currentTarget = latestLiveTargetsRef.current.find(
              (item) => item.member.memberId === memberId,
            );
            const threadStillMatches =
              currentTarget === undefined || currentTarget.member.threadId === threadId;
            const suppressed =
              accepted && threadStillMatches
                ? liveObserver.suppressGrace(
                    memberId,
                    stopGuard ?? { roomId: roomAtStart, threadId },
                  )
                : false;
            if (accepted && threadStillMatches && suppressed) {
              const timer = window.setTimeout(() => {
                if (stoppingRequestSeqRef.current.get(memberId) !== reqSeq) return;
                stoppingTimersRef.current.delete(memberId);
                stoppingThreadsRef.current.delete(memberId);
                setStoppingMemberIds((prev) => {
                  if (!prev.has(memberId)) return prev;
                  const next = new Set(prev);
                  next.delete(memberId);
                  return next;
                });
              }, STOP_PENDING_TIMEOUT_MS);
              stoppingTimersRef.current.set(memberId, timer);
            } else {
              clearStoppingTimer(memberId);
              if (stoppingThreadsRef.current.get(memberId) === threadId) {
                stoppingThreadsRef.current.delete(memberId);
              }
              setStoppingMemberIds((prev) => {
                if (!prev.has(memberId)) return prev;
                const next = new Set(prev);
                next.delete(memberId);
                return next;
              });
            }
          })();
        };

  const handleRetryStopRoom = (): void => {
    const targetRoomId = room.roomId;
    const attemptSeq = ++stopRoomAttemptSeqRef.current;
    setStoppingRoomId(targetRoomId);
    void groupStore
      .stopRoom(targetRoomId)
      .catch(() => undefined)
      .finally(() => {
        if (stopRoomAttemptSeqRef.current === attemptSeq) {
          setStoppingRoomId((prev) => (prev === targetRoomId ? null : prev));
        }
      });
  };

  const handleStopAll =
    sessions === undefined
      ? undefined
      : (): void => {
          if (handleStopMember === undefined) return;
          const roomAtStart = room.roomId;
          const roomTitleAtStart = room.title;
          const attemptSeq = ++stopRoomAttemptSeqRef.current;
          const targetsToCancel = liveTargets
            .filter((target) => !stoppingMemberIds.has(target.member.memberId))
            .map((target) => {
              const stopToken = liveObserver.getMemberStopToken(
                target.member.memberId,
                target.member.threadId,
              );
              const probedTurnPromise =
                stopToken?.turnKey != null
                  ? Promise.resolve(null)
                  : sessions
                      .using(
                        target.member.threadId as SessionId,
                        { source: "groupLivePreview" },
                        (ref) => inspectSessionLatestTurn(ref),
                      )
                      .catch(() => null);
              return {
                memberId: target.member.memberId,
                threadId: target.member.threadId,
                stopToken,
                probedTurnPromise,
              };
            });
          setStoppingRoomId(roomAtStart);
          if (targetsToCancel.length > 0) {
            setStoppingMemberIds((prev) => {
              const next = new Set(prev);
              for (const target of targetsToCancel) next.add(target.memberId);
              return next;
            });
          }
          // Wait for `codexhost/groups/stop` to settle before cancelling active turns so queued
          // wakes cannot launch on `threadIdle` before the host pauses relays and clears wakes.
          // Simultaneously probe turn identity for targets not yet retained by liveObserver.
          const stopRoomResultPromise = groupStore
            .stopRoom(roomAtStart)
            .then(() => ({ ok: true as const }))
            .catch((error: unknown) => ({
              ok: false as const,
              message:
                error instanceof Error && error.message.trim().length > 0
                  ? error.message.trim()
                  : String(error),
            }));
          const allProbesPromise = Promise.all(
            targetsToCancel.map((target) => target.probedTurnPromise),
          );
          void Promise.all([stopRoomResultPromise, allProbesPromise]).then(
            ([stopOutcome, probeResults]) => {
              if (stopRoomAttemptSeqRef.current === attemptSeq) {
                setStoppingRoomId((prev) => (prev === roomAtStart ? null : prev));
              }
              if (!stopOutcome.ok && mountedRoomIdRef.current !== roomAtStart) {
                groupStore.showNotice(
                  t("stopRoom.failedNotice", {
                    title: roomTitleAtStart,
                    message: stopOutcome.message,
                  }),
                );
              }
              let skippedUnknownTurnCount = 0;
              targetsToCancel.forEach((target, index) => {
                const probed = probeResults[index] ?? null;
                const probedClosedAtClick =
                  target.stopToken?.turnKey == null && probed?.closed === true;
                const capturedTurnKey =
                  target.stopToken?.turnKey ??
                  (probed !== null && !probed.closed ? probed.turnKey : null);

                // Never issue an unguarded cancel after an async stopRoom wait when the target's
                // click-time Turn identity could not be confirmed: a newer Turn may have started.
                if (capturedTurnKey === null) {
                  if (!probedClosedAtClick) skippedUnknownTurnCount += 1;
                  if (mountedRoomIdRef.current === roomAtStart) {
                    setStoppingMemberIds((prev) => {
                      if (!prev.has(target.memberId)) return prev;
                      const next = new Set(prev);
                      next.delete(target.memberId);
                      return next;
                    });
                  }
                  return;
                }

                if (mountedRoomIdRef.current === roomAtStart) {
                  const currentTarget = latestLiveTargetsRef.current.find(
                    (item) => item.member.memberId === target.memberId,
                  );
                  const stillSameTarget =
                    !probedClosedAtClick &&
                    currentTarget !== undefined &&
                    currentTarget.member.threadId === target.threadId &&
                    (target.stopToken === null ||
                      liveObserver.isMemberStopTokenCurrent(target.stopToken));
                  let effectiveToken = target.stopToken;
                  let turnReplacedSinceProbe = false;
                  if (
                    stillSameTarget &&
                    (target.stopToken === null || target.stopToken.turnKey === null)
                  ) {
                    const refreshedToken = liveObserver.getMemberStopToken(
                      target.memberId,
                      target.threadId,
                    );
                    if (
                      refreshedToken !== null &&
                      refreshedToken.turnKey !== null &&
                      refreshedToken.turnKey !== capturedTurnKey
                    ) {
                      turnReplacedSinceProbe = true;
                    } else if (refreshedToken !== null) {
                      effectiveToken = refreshedToken;
                    }
                  }
                  if (!stillSameTarget || turnReplacedSinceProbe) {
                    setStoppingMemberIds((prev) => {
                      if (!prev.has(target.memberId)) return prev;
                      const next = new Set(prev);
                      next.delete(target.memberId);
                      return next;
                    });
                    return;
                  }
                  handleStopMember(
                    target.memberId,
                    target.threadId,
                    effectiveToken,
                    capturedTurnKey,
                  );
                } else {
                  void sessions
                    .using(target.threadId as SessionId, { source: "groupLivePreview" }, (ref) => {
                      const latestTurn = inspectSessionLatestTurn(ref);
                      if (
                        latestTurn === null ||
                        latestTurn.closed ||
                        latestTurn.turnKey !== capturedTurnKey
                      ) {
                        return { ok: false as const };
                      }
                      return ref.binding.session.cancel();
                    })
                    .catch(() => undefined);
                }
              });
              if (skippedUnknownTurnCount > 0) {
                groupStore.showNotice(t("stopRoom.unknownTurnSkipped"));
              }
            },
          );
        };

  const stopRoomError = state.stopErrorByRoom[room.roomId] ?? null;
  const allTargetsStopping =
    stoppingRoomId === room.roomId ||
    (liveTargets.length > 0 &&
      liveTargets.every((target) => stoppingMemberIds.has(target.member.memberId)));

  const cwdOfThread = (threadId: string): string | undefined =>
    sessionList.byId[threadId as SessionId]?.cwd;
  return (
    <div className={css.page} data-group-chat-page={room.roomId}>
      <GroupChatHeader
        room={room}
        sessionList={sessionList}
        sessionStatuses={sessionStatuses}
        groupStore={groupStore}
        onOpenAddMember={() => setAddMemberOpen(true)}
        loadModelCatalog={loadModelCatalog}
        onHandoffMember={handoffMember}
        supportsMemberSidebarVisibility={supportsMemberSidebarVisibility}
        workspaceSidebarExpanded={isWorkspaceSidebarExpanded}
        onToggleWorkspaceSidebar={
          openWorkspaceSidebar === undefined
            ? undefined
            : () => {
                void Promise.resolve(openWorkspaceSidebar("toggle")).catch(() => undefined);
              }
        }
        onOpenWorkspaceFiles={
          openWorkspaceSidebar === undefined
            ? undefined
            : () => {
                void Promise.resolve(openWorkspaceSidebar("files")).catch(() => undefined);
              }
        }
        t={t}
      />

      {stopRoomError !== null && (
        <div className={css.stopErrorBar} role="alert" data-group-stop-error-banner="true">
          <div className={css.stopErrorItem}>
            <div className={css.stopErrorInfo}>
              <IconWarningOutlineRegular size={14} style={{ flex: "none" }} />
              <span>{t("stopRoom.failed", { message: stopRoomError })}</span>
            </div>
            <div className={css.stopErrorActions}>
              <button
                type="button"
                className={css.stopErrorAction}
                disabled={stoppingRoomId === room.roomId}
                onClick={handleRetryStopRoom}
              >
                {stoppingRoomId === room.roomId ? t("stopRoom.retrying") : t("stopRoom.retry")}
              </button>
              <button
                type="button"
                className={css.stopErrorDismiss}
                aria-label={t("stopRoom.dismiss")}
                onClick={() => groupStore.clearStopError(room.roomId)}
              >
                {t("stopRoom.dismiss")}
              </button>
            </div>
          </div>
        </div>
      )}

      {topNeedsYouItems.length > 0 && (
        <div className={css.needsYouBar} role="region" aria-label={t("needsYou.title")}>
          {topNeedsYouItems.map((item) => (
            <div key={item.member.memberId} className={css.needsYouItem}>
              <div className={css.needsYouInfo}>
                <IconWarningOutlineRegular size={14} style={{ flex: "none" }} />
                <MemberAvatar member={item.member} size={18} />
                <span className={css.needsYouMemberName}>{item.member.displayName}</span>
                <span className={css.needsYouHarness}>
                  · {harnessLabelOf(item.member.harnessId)}
                </span>
                <span className={css.needsYouKind}>· {t(`needsYou.${item.kind}`)}</span>
              </div>
              <button
                type="button"
                className={css.needsYouAction}
                onClick={() => groupStore.jumpToMemberThread(room.roomId, item.member.threadId)}
              >
                {t("needsYou.action")}
              </button>
            </div>
          ))}
        </div>
      )}

      <div ref={setBodyEl} className={css.pageBody}>
        <GroupWidthControls container={bodyEl} />
        {state.roomError !== null && messages.length === 0 ? (
          <div className={css.centerState} role="alert">
            <IconWarningOutlineRegular size={18} />
            <span>{t("load.failed", { message: state.roomError })}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void groupStore.loadRoom(room.roomId).catch(() => undefined);
              }}
            >
              {t("retry")}
            </Button>
          </div>
        ) : loadingRoom ? (
          <div className={css.centerState}>
            <StateDot state="ongoing" />
            <span>{t("loading")}</span>
          </div>
        ) : (
          <GroupTimeline
            room={room}
            messages={messages}
            hasMore={hasMore}
            loadingOlder={loadingOlder}
            liveEntries={liveEntries}
            harnessLabelOf={harnessLabelOf}
            cwdOfThread={cwdOfThread}
            groupStore={groupStore}
            onLoadEarlier={() => {
              void groupStore.loadOlderMessages(room.roomId).catch(() => undefined);
            }}
            onJumpThread={(threadId) => groupStore.jumpToMemberThread(room.roomId, threadId)}
            onStopMember={handleStopMember}
            stoppingMemberIds={stoppingMemberIds}
            onReply={(msg) => setReplyTarget(msg)}
            onFollowingTailChange={setFollowingTail}
            onOpenFile={openFile}
            hideLocalFileActions={hideLocalFileActions ?? room.remote !== undefined}
            t={t}
          />
        )}

        <GroupComposer
          key={room.roomId}
          room={room}
          replyTarget={replyTarget}
          runningCount={liveTargets.length}
          stoppingAll={allTargetsStopping}
          onStopAll={handleStopAll}
          onClearReply={() => setReplyTarget(null)}
          onSend={handleSend}
          onChangePolicy={async (patch) => {
            await groupStore.updateRoom({ roomId: room.roomId, ...patch });
          }}
          t={t}
        />
      </div>

      <GroupEditorModal
        open={addMemberOpen}
        mode="add-member"
        existingRoom={room}
        rolesStore={rolesStore}
        loadRoles={loadRoles}
        harnessCatalog={harnessCatalog}
        workspacesList={workspacesList}
        sessionsList={sessionsList}
        searchSessions={searchSessions}
        loadSessionSummary={loadSessionSummary}
        loadMoreSessions={loadMoreSessions}
        onAddMembers={handleAddMembers}
        onClose={() => setAddMemberOpen(false)}
        t={t}
      />
    </div>
  );
}
