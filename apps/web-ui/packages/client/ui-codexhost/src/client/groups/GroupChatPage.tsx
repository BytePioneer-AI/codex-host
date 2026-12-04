/** Main-column Multi-Harness Group Chat panel (`GROUP_CHAT_PANEL_ID = "codexhost-group-chat"`). */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type {
  AgentRole,
  GroupCreateMemberInput,
  GroupMessage,
  GroupUnmentionedPolicy,
} from "@codexhost/shared-contracts";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconWarningOutlineRegular, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { deriveRoomActivity, deriveRoomNeedsYou } from "./derive.ts";
import { GroupChatHeader } from "./GroupChatHeader.tsx";
import { GroupComposer, type GroupComposerSendPayload } from "./GroupComposer.tsx";
import { GroupEditorModal } from "./GroupEditorModal.tsx";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { GroupTimeline } from "./GroupTimeline.tsx";
import { GroupWidthControls } from "./GroupWidthControls.tsx";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatPageFace {
  readonly groupStore: GroupStore;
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
  readonly supportsMemberSidebarVisibility?: boolean | undefined;
}

export type GroupChatPageProps = GroupChatPageFace & PropsLocale<"codexhostGroups">;

export function GroupChatPage({
  groupStore,
  sessionsList,
  sessionStatus,
  workspacesList,
  rolesStore,
  loadRoles,
  harnessCatalog,
  searchSessions,
  loadSessionSummary,
  loadMoreSessions,
  supportsMemberSidebarVisibility,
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

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<GroupMessage | null>(null);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);

  const activeRoomId = state.activeRoomId ?? state.rooms[0]?.roomId ?? null;
  const room =
    activeRoomId === null ? undefined : state.rooms.find((item) => item.roomId === activeRoomId);

  useEffect(() => {
    void groupStore.loadRooms().catch(() => undefined);
  }, [groupStore]);

  useEffect(() => {
    setReplyTarget(null);
    setAddMemberOpen(false);
    if (activeRoomId !== null) {
      void groupStore.loadRoom(activeRoomId).catch(() => undefined);
    }
  }, [activeRoomId, groupStore]);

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

  const messages = state.messagesByRoom[room.roomId] ?? [];
  const hasMore = state.hasMoreByRoom[room.roomId] ?? false;
  const loadingRoom = state.loadingRoomId === room.roomId && messages.length === 0;
  const loadingOlder = state.loadingOlderRoomId === room.roomId;
  const needsYouItems = deriveRoomNeedsYou(room, sessionList, sessionStatuses);
  const activity = deriveRoomActivity(room, sessionList, sessionStatuses);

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
      ...(payload.targetMemberIds === undefined
        ? {}
        : { targetMemberIds: payload.targetMemberIds }),
      ...(payload.mentionAll === true ? { mentionAll: true } : {}),
    });
  };

  const handleChangePolicy = async (policy: GroupUnmentionedPolicy): Promise<void> => {
    await groupStore.updateRoom({ roomId: room.roomId, unmentionedPolicy: policy });
  };

  return (
    <div className={css.page} data-group-chat-page={room.roomId}>
      <GroupChatHeader
        room={room}
        sessionList={sessionList}
        sessionStatuses={sessionStatuses}
        groupStore={groupStore}
        onOpenAddMember={() => setAddMemberOpen(true)}
        supportsMemberSidebarVisibility={supportsMemberSidebarVisibility}
        t={t}
      />

      {needsYouItems.length > 0 && (
        <div className={css.needsYouBar} role="region" aria-label={t("needsYou.title")}>
          {needsYouItems.map((item) => (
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
            runningMembers={activity.runningMembers}
            harnessLabelOf={harnessLabelOf}
            groupStore={groupStore}
            onLoadEarlier={() => {
              void groupStore.loadOlderMessages(room.roomId).catch(() => undefined);
            }}
            onJumpThread={(threadId) => groupStore.jumpToMemberThread(room.roomId, threadId)}
            onReply={(msg) => setReplyTarget(msg)}
            t={t}
          />
        )}

        <GroupComposer
          key={room.roomId}
          room={room}
          replyTarget={replyTarget}
          onClearReply={() => setReplyTarget(null)}
          onSend={handleSend}
          onChangePolicy={handleChangePolicy}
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
