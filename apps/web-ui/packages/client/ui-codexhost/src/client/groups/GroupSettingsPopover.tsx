/** Lightweight unmasked 384px anchored Group Settings popover with compact 2-tab layout. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  MAX_GROUP_AGENT_HOPS,
  resolveGroupMaxAgentHops,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  PortalContainerProvider,
  SegmentedTabs,
  Switch,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import {
  canConfigureGroupRoomAvatar,
  parseGroupMaxAgentHopsInput,
  type RemotePeerSummaryLike,
} from "./derive.ts";
import { GroupAvatarPopover } from "./GroupAvatarPopover.tsx";
import { GroupMemberManagement } from "./GroupMemberManagement.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import {
  applyPendingReplyPolicy,
  createLatestPolicyQueue,
  resolveReplyPolicySelectionId,
  type LatestPolicyQueue,
  type PendingReplyPolicy,
  type ReplyPolicySelectionId,
} from "./reply-target.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupSettingsPopover.module.css";

type PopoverTab = "general" | "members";

export interface GroupSettingsPopoverProps {
  readonly open: boolean;
  readonly anchor: ReactNode;
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly effectiveLeaderMemberId?: string | undefined;
  readonly leaderModeSupported: boolean;
  readonly leaderError: string | null;
  readonly onSelectLeader: (nextLeaderId: string | null) => void;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly reconnectingPeerIds?: ReadonlySet<string> | undefined;
  readonly onReconnectPeer?: ((peerId: string) => Promise<void>) | undefined;
  readonly groupStore: GroupStore;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly memberSidebarVisibilitySupported: boolean;
  readonly canAddMembers: boolean;
  readonly addMemberDisabled?: boolean | undefined;
  readonly addMemberDisabledReason?: string | undefined;
  readonly onOpenAddMember: () => void;
  readonly onJumpMemberThread: (member: GroupMember) => void;
  readonly onRequestRemoveMember: (member: GroupMember) => void;
  readonly onRequestDeleteRoom: () => void;
  readonly onRequestResetAllMembers: () => void;
  readonly onNotify: (message: string) => void;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupSettingsPopover({
  open,
  anchor,
  room,
  members,
  effectiveLeaderMemberId,
  leaderModeSupported,
  leaderError,
  onSelectLeader,
  sessionList,
  sessionStatuses,
  workspacesSnapshot,
  peersByHostId,
  reconnectingPeerIds,
  onReconnectPeer,
  groupStore,
  harnessLabelOf,
  memberSidebarVisibilitySupported,
  canAddMembers,
  addMemberDisabled = false,
  addMemberDisabledReason,
  onOpenAddMember,
  onJumpMemberThread,
  onRequestRemoveMember,
  onRequestDeleteRoom,
  onRequestResetAllMembers,
  onNotify,
  onClose,
  t,
}: GroupSettingsPopoverProps): ReactNode {
  const effectiveMaxAgentHops = resolveGroupMaxAgentHops(room);
  const memberConfigCache = getRoomMemberConfigCache(groupStore);
  const [activeTab, setActiveTab] = useState<PopoverTab>("general");
  const [avatarPopoverOpen, setAvatarPopoverOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [popoverPortalHost, setPopoverPortalHost] = useState<HTMLDivElement | null>(null);

  const [nameDraft, setNameDraft] = useState(room.title);
  const [nameSavedFlash, setNameSavedFlash] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const nameDraftRef = useRef(nameDraft);
  nameDraftRef.current = nameDraft;
  const lastSubmittedTitleRef = useRef<string | null>(null);
  const nameSavedTimerRef = useRef<number | null>(null);

  const [hopsDraft, setHopsDraft] = useState(String(effectiveMaxAgentHops));
  const [hopsError, setHopsError] = useState<string | null>(null);
  const hopsDraftRef = useRef(hopsDraft);
  hopsDraftRef.current = hopsDraft;
  const lastSubmittedHopsRef = useRef<number | null>(null);

  const [pendingPolicy, setPendingPolicy] = useState<PendingReplyPolicy | null>(null);

  const tabsId = useId();
  const nameInputId = useId();
  const hopsInputId = useId();
  const hopsHintId = `${hopsInputId}-hint`;

  const activeRoomIdRef = useRef(room.roomId);
  activeRoomIdRef.current = room.roomId;
  const roomTitleRef = useRef(room.title);
  roomTitleRef.current = room.title;
  const effectiveMaxAgentHopsRef = useRef(effectiveMaxAgentHops);
  effectiveMaxAgentHopsRef.current = effectiveMaxAgentHops;
  const allowAgentMentionsRef = useRef(room.allowAgentMentions);
  allowAgentMentionsRef.current = room.allowAgentMentions;
  const translateRef = useRef(t);
  translateRef.current = t;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const prevRoomIdRef = useRef(room.roomId);

  const policyQueueRef = useRef<LatestPolicyQueue | null>(null);
  policyQueueRef.current ??= createLatestPolicyQueue({
    onPendingChange: (next) => setPendingPolicy(next),
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      onNotifyRef.current(translateRef.current("composer.policyUpdateFailed", { message: msg }));
    },
  });

  const ime = useImeGuard(`${room.roomId}:${String(open)}:${activeTab}:${String(advancedOpen)}`);

  useEffect(() => {
    setNameDraft(room.title);
    lastSubmittedTitleRef.current = null;
    setNameError(null);
  }, [room.title]);

  useEffect(() => {
    setHopsDraft(String(effectiveMaxAgentHops));
    lastSubmittedHopsRef.current = null;
    setHopsError(null);
  }, [effectiveMaxAgentHops]);

  useEffect(() => {
    if (!open) {
      setActiveTab("general");
      setAvatarPopoverOpen(false);
      setAdvancedOpen(false);
      setNameError(null);
      setHopsError(null);
      return;
    }
    if (members.length > 0) {
      memberConfigCache.prefetch(room.roomId);
    }
  }, [open, memberConfigCache, members.length, room.roomId]);

  useEffect(() => {
    const roomChanged = prevRoomIdRef.current !== room.roomId;
    prevRoomIdRef.current = room.roomId;
    if (!roomChanged) return;
    setActiveTab("general");
    setAvatarPopoverOpen(false);
    setAdvancedOpen(false);
    setNameSavedFlash(false);
    setNameError(null);
    setHopsError(null);
    lastSubmittedTitleRef.current = null;
    lastSubmittedHopsRef.current = null;
    policyQueueRef.current?.reset();
  }, [room.roomId]);

  useEffect(
    () => () => {
      if (nameSavedTimerRef.current !== null) {
        window.clearTimeout(nameSavedTimerRef.current);
      }
      policyQueueRef.current?.reset();
    },
    [],
  );

  const effectiveLeaderMember =
    effectiveLeaderMemberId !== undefined
      ? members.find((member) => member.memberId === effectiveLeaderMemberId)
      : undefined;
  const displayRoom = useMemo(
    () => applyPendingReplyPolicy(room, pendingPolicy),
    [room, pendingPolicy],
  );
  const savedPolicyId = resolveReplyPolicySelectionId(room);
  const selectedPolicyId = pendingPolicy?.id ?? savedPolicyId;
  const defaultMemberId = displayRoom.unmentionedMemberId;
  const leaderModeActive = leaderModeSupported && effectiveLeaderMemberId !== undefined;
  const isDefaultSyncedWithLeader =
    leaderModeActive &&
    pendingPolicy === null &&
    room.leaderSyncedDefaultMember === true &&
    displayRoom.unmentionedPolicy === "none" &&
    displayRoom.unmentionedMemberId === effectiveLeaderMemberId;

  const allowMentionsLabel = t(
    leaderModeActive ? "settings.allowAgentMentions.leader" : "settings.allowAgentMentions",
  );
  const allowMentionsDesc = t(
    leaderModeActive
      ? "settings.allowAgentMentions.leaderDesc"
      : "settings.allowAgentMentions.desc",
  );

  const triggerNameSavedFlash = useCallback((): void => {
    if (nameSavedTimerRef.current !== null) {
      window.clearTimeout(nameSavedTimerRef.current);
    }
    setNameSavedFlash(true);
    nameSavedTimerRef.current = window.setTimeout(() => {
      nameSavedTimerRef.current = null;
      setNameSavedFlash(false);
    }, 1800);
  }, []);

  const commitRoomName = useCallback((): void => {
    const trimmed = nameDraftRef.current.trim();
    const currentTitle = roomTitleRef.current;
    if (!trimmed) {
      setNameDraft(currentTitle);
      setNameError(null);
      return;
    }
    if (trimmed === currentTitle || trimmed === lastSubmittedTitleRef.current) {
      setNameError(null);
      return;
    }
    const targetRoomId = activeRoomIdRef.current;
    lastSubmittedTitleRef.current = trimmed;
    setNameError(null);
    void groupStore
      .updateRoom({ roomId: targetRoomId, title: trimmed })
      .then(() => {
        if (activeRoomIdRef.current !== targetRoomId) return;
        triggerNameSavedFlash();
      })
      .catch((err: unknown) => {
        if (activeRoomIdRef.current !== targetRoomId) return;
        lastSubmittedTitleRef.current = null;
        setNameDraft(roomTitleRef.current);
        const msg = translateRef.current("settings.nameSaveFailed", {
          message: err instanceof Error ? err.message : String(err),
        });
        setNameError(msg);
        onNotifyRef.current(msg);
      });
  }, [groupStore, triggerNameSavedFlash]);

  const commitHops = useCallback((): void => {
    const currentHops = effectiveMaxAgentHopsRef.current;
    const parsed = parseGroupMaxAgentHopsInput(hopsDraftRef.current);
    if (parsed === null) {
      setHopsDraft(String(currentHops));
      setHopsError(null);
      return;
    }
    setHopsDraft(String(parsed));
    setHopsError(null);
    if (parsed === currentHops || parsed === lastSubmittedHopsRef.current) {
      return;
    }
    const targetRoomId = activeRoomIdRef.current;
    lastSubmittedHopsRef.current = parsed;
    void groupStore
      .updateRoom({ roomId: targetRoomId, maxAgentHops: parsed })
      .catch((err: unknown) => {
        if (activeRoomIdRef.current !== targetRoomId) return;
        lastSubmittedHopsRef.current = null;
        setHopsDraft(String(effectiveMaxAgentHopsRef.current));
        setHopsError(err instanceof Error ? err.message : String(err));
      });
  }, [groupStore]);

  const flushPendingEdits = useCallback((): void => {
    commitRoomName();
    if (allowAgentMentionsRef.current) {
      commitHops();
    }
  }, [commitHops, commitRoomName]);

  const handleClose = useCallback((): void => {
    flushPendingEdits();
    setActiveTab("general");
    setAvatarPopoverOpen(false);
    setAdvancedOpen(false);
    onClose();
  }, [flushPendingEdits, onClose]);

  const handleTabChange = useCallback(
    (nextTab: PopoverTab): void => {
      if (nextTab === activeTab) return;
      if (activeTab === "general") {
        flushPendingEdits();
      }
      setActiveTab(nextTab);
    },
    [activeTab, flushPendingEdits],
  );

  const replySummaryText = useMemo((): string => {
    if (isDefaultSyncedWithLeader) {
      return t("settings.advancedRouting.replyFollowsLeader");
    }
    if (selectedPolicyId.startsWith("member:")) {
      const memberId = selectedPolicyId.slice("member:".length);
      const member = members.find((m) => m.memberId === memberId);
      if (member) {
        return t("settings.advancedRouting.replyFixed", { name: member.displayName });
      }
    }
    if (selectedPolicyId === "policy:last_speaker") {
      return t("settings.advancedRouting.replyLastSpeaker");
    }
    if (selectedPolicyId === "policy:all") {
      return t("settings.advancedRouting.replyAll");
    }
    return t("settings.advancedRouting.replyNone");
  }, [isDefaultSyncedWithLeader, members, selectedPolicyId, t]);

  const advancedSummary = useMemo((): string => {
    if (!room.allowAgentMentions) {
      return replySummaryText;
    }
    const hopsText =
      effectiveMaxAgentHops === 0
        ? t("settings.advancedRouting.hopsUnlimited")
        : t("settings.advancedRouting.hopsCount", { hops: String(effectiveMaxAgentHops) });
    return t("settings.advancedRouting.summary", { reply: replySummaryText, hops: hopsText });
  }, [effectiveMaxAgentHops, replySummaryText, room.allowAgentMentions, t]);

  const showUnlimitedBadgeInCollapsed =
    !advancedOpen && room.allowAgentMentions && effectiveMaxAgentHops === 0;

  return (
    <Menu
      open={open}
      onClose={handleClose}
      align="end"
      portal
      listClassName={css.menuSurface}
      anchor={anchor}
    >
      <div
        ref={setPopoverPortalHost}
        className={css.popover}
        data-group-settings-popover={activeTab}
        onClick={(e) => e.stopPropagation()}
      >
        <PortalContainerProvider container={popoverPortalHost}>
          <div className={css.tabsBar}>
            <SegmentedTabs<PopoverTab>
              label={t("settings.tabsLabel")}
              value={activeTab}
              onChange={handleTabChange}
              className={css.compactTabs}
              items={[
                {
                  value: "general",
                  id: `${tabsId}-general`,
                  panelId: `${tabsId}-panel-general`,
                  label: <span className={css.tabLabel}>{t("settings.tab.general")}</span>,
                },
                {
                  value: "members",
                  id: `${tabsId}-members`,
                  panelId: `${tabsId}-panel-members`,
                  label: (
                    <span className={css.tabLabel}>
                      <span>{t("settings.tab.members")}</span>
                      <span className={css.tabCount}>({members.length})</span>
                    </span>
                  ),
                },
              ]}
            />
          </div>

          {activeTab === "general" ? (
            <div
              id={`${tabsId}-panel-general`}
              role="tabpanel"
              aria-labelledby={`${tabsId}-general`}
            >
              <div className={css.generalBody}>
                <div className={css.field}>
                  <div className={css.labelRow}>
                    <label className={css.label} htmlFor={nameInputId}>
                      {t(
                        canConfigureGroupRoomAvatar(room)
                          ? "settings.avatar.identityLabel"
                          : "settings.name",
                      )}
                    </label>
                    <div className={css.labelActions}>
                      {nameSavedFlash && (
                        <span className={css.savedBadge} role="status">
                          <IconCheckOutlineRegular size={10} />
                          <span>{t("settings.nameSaved")}</span>
                        </span>
                      )}
                      {canConfigureGroupRoomAvatar(room) && (
                        <button
                          type="button"
                          className={clsx(
                            css.avatarChangeBtn,
                            avatarPopoverOpen && css.avatarChangeBtnActive,
                          )}
                          aria-expanded={avatarPopoverOpen}
                          data-group-avatar-external-toggle=""
                          onClick={() => setAvatarPopoverOpen((prev) => !prev)}
                        >
                          {t("settings.avatar.change")}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className={css.identityRow}>
                    {canConfigureGroupRoomAvatar(room) && (
                      <GroupAvatarPopover
                        room={room}
                        members={members}
                        groupStore={groupStore}
                        variant="inline"
                        side="left"
                        align="start"
                        open={avatarPopoverOpen}
                        onOpenChange={setAvatarPopoverOpen}
                        onSaved={triggerNameSavedFlash}
                        onNotify={onNotify}
                        t={t}
                      />
                    )}
                    <input
                      id={nameInputId}
                      type="text"
                      className={css.textInput}
                      value={nameDraft}
                      onChange={(e) => {
                        setNameDraft(e.target.value);
                        setNameError(null);
                      }}
                      onCompositionStart={ime.onCompositionStart}
                      onCompositionEnd={ime.onCompositionEnd}
                      onBlur={() => {
                        ime.onBlur();
                        commitRoomName();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !ime.isComposing(e)) {
                          e.preventDefault();
                          commitRoomName();
                          e.currentTarget.blur();
                        } else if (e.key === "Escape" && nameDraft !== room.title) {
                          e.preventDefault();
                          e.stopPropagation();
                          setNameDraft(room.title);
                          setNameError(null);
                        }
                      }}
                    />
                  </div>
                  {nameError !== null && (
                    <div className={css.errorText} role="alert">
                      {nameError}
                    </div>
                  )}
                </div>

                <div className={css.divider} />

                {leaderModeSupported && members.length > 0 && (
                  <div className={css.field}>
                    <span className={css.label}>{t("settings.leaderMode")}</span>
                    <SelectField<string>
                      size="sm"
                      portal
                      ariaLabel={t("settings.leaderMode")}
                      value={effectiveLeaderMemberId ?? ""}
                      options={[
                        { value: "", label: t("settings.leaderMode.off") },
                        ...members
                          .filter(
                            (member) =>
                              member.status === "active" ||
                              member.memberId === effectiveLeaderMemberId,
                          )
                          .map((member) => ({
                            value: member.memberId,
                            label: t(
                              member.status === "muted"
                                ? "settings.leaderMode.memberMuted"
                                : "settings.leaderMode.member",
                              { name: member.displayName },
                            ),
                          })),
                      ]}
                      onChange={(nextLeaderId) => {
                        onSelectLeader(nextLeaderId === "" ? null : nextLeaderId);
                      }}
                    />
                    <div className={css.hint}>
                      {t(
                        leaderModeActive
                          ? "settings.leaderMode.hint"
                          : "settings.leaderMode.offHint",
                      )}
                    </div>
                    {effectiveLeaderMember?.status === "muted" && (
                      <div className={css.cautionNote} role="note" data-group-leader-muted-note="">
                        <IconWarningOutlineRegular size={13} className={css.cautionIcon} />
                        <span>{t("settings.leaderMode.mutedCaution")}</span>
                      </div>
                    )}
                    {leaderError !== null && (
                      <div className={css.errorText} role="alert" data-group-leader-error="">
                        {leaderError}
                      </div>
                    )}
                  </div>
                )}

                <div className={css.switchRow}>
                  <div className={css.switchCopy}>
                    <span className={css.label}>{allowMentionsLabel}</span>
                    <div className={css.hint}>{allowMentionsDesc}</div>
                  </div>
                  <Switch
                    checked={room.allowAgentMentions}
                    label={allowMentionsLabel}
                    onChange={(next) => {
                      void groupStore
                        .updateRoom({ roomId: room.roomId, allowAgentMentions: next })
                        .catch(() => undefined);
                    }}
                  />
                </div>

                {leaderModeActive && !room.allowAgentMentions && (
                  <div className={css.cautionNote} role="note" data-group-leader-relay-off-note="">
                    <IconWarningOutlineRegular size={13} className={css.cautionIcon} />
                    <span>{t("settings.allowAgentMentions.leaderOffCaution")}</span>
                  </div>
                )}

                <div className={css.disclosureBox}>
                  <button
                    type="button"
                    className={css.disclosureTrigger}
                    aria-expanded={advancedOpen}
                    data-group-advanced-routing-toggle=""
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                  >
                    <span className={css.disclosureLeft}>
                      <IconChevronDownOutlineRegular
                        size={12}
                        className={clsx(
                          css.disclosureChevron,
                          advancedOpen && css.disclosureChevronOpen,
                        )}
                      />
                      <span className={css.disclosureTitle}>{t("settings.advancedRouting")}</span>
                    </span>
                    <span className={css.disclosureSummary} title={advancedSummary}>
                      {showUnlimitedBadgeInCollapsed && (
                        <IconWarningOutlineRegular size={12} className={css.disclosureWarnIcon} />
                      )}
                      <span className={css.disclosureSummaryText}>{advancedSummary}</span>
                    </span>
                  </button>

                  {advancedOpen && (
                    <div className={css.disclosureBody}>
                      <div className={css.field}>
                        <div className={css.labelRow}>
                          <span className={css.label}>{t("settings.unmentioned")}</span>
                          {isDefaultSyncedWithLeader && (
                            <span className={css.syncBadge} data-group-default-follows-leader="">
                              {t("settings.unmentioned.followsLeader")}
                            </span>
                          )}
                        </div>
                        <SelectField<ReplyPolicySelectionId>
                          size="sm"
                          portal
                          ariaLabel={t("settings.unmentioned")}
                          value={selectedPolicyId}
                          options={[
                            { value: "policy:none", label: t("settings.unmentioned.none") },
                            {
                              value: "policy:last_speaker",
                              label: t("settings.unmentioned.last_speaker"),
                            },
                            { value: "policy:all", label: t("settings.unmentioned.all") },
                            ...members
                              .filter(
                                (member) =>
                                  member.status === "active" || member.memberId === defaultMemberId,
                              )
                              .map((member) => ({
                                value: `member:${member.memberId}` as const,
                                label: t(
                                  member.status === "muted"
                                    ? "settings.unmentioned.memberMuted"
                                    : "settings.unmentioned.member",
                                  { name: member.displayName },
                                ),
                              })),
                          ]}
                          onChange={(next) => {
                            policyQueueRef.current?.select(next, savedPolicyId, async (patch) => {
                              await groupStore.updateRoom({ roomId: room.roomId, ...patch });
                            });
                          }}
                        />
                        {isDefaultSyncedWithLeader && (
                          <div className={css.hint}>
                            {t("settings.unmentioned.followsLeaderHint")}
                          </div>
                        )}
                      </div>

                      {room.allowAgentMentions && (
                        <div className={css.field}>
                          <div className={css.numberRow}>
                            <div className={css.switchCopy}>
                              <label className={css.label} htmlFor={hopsInputId}>
                                {t("settings.maxAgentHops")}
                              </label>
                              <div className={css.hint} id={hopsHintId}>
                                {t("settings.maxAgentHops.hint")}
                              </div>
                            </div>
                            <input
                              id={hopsInputId}
                              aria-describedby={hopsHintId}
                              type="number"
                              min={0}
                              max={MAX_GROUP_AGENT_HOPS}
                              className={css.numberInput}
                              value={hopsDraft}
                              onChange={(e) => {
                                setHopsDraft(e.target.value);
                                setHopsError(null);
                              }}
                              onCompositionStart={ime.onCompositionStart}
                              onCompositionEnd={ime.onCompositionEnd}
                              onBlur={() => {
                                ime.onBlur();
                                commitHops();
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !ime.isComposing(e)) {
                                  e.preventDefault();
                                  commitHops();
                                }
                              }}
                            />
                          </div>
                          {hopsError !== null && (
                            <div className={css.errorText} role="alert">
                              {hopsError}
                            </div>
                          )}
                          {effectiveMaxAgentHops === 0 && (
                            <div className={css.cautionNote} role="note">
                              <IconWarningOutlineRegular size={13} className={css.cautionIcon} />
                              <span>{t("settings.maxAgentHops.unlimitedCaution")}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className={css.footer}>
                <button
                  type="button"
                  className={clsx(css.pinBtn, room.pinned && css.pinBtnActive)}
                  aria-pressed={room.pinned}
                  onClick={() => {
                    void groupStore
                      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
                      .catch(() => undefined);
                  }}
                >
                  {room.pinned ? (
                    <IconPinFillRegular size={13} />
                  ) : (
                    <IconPinOutlineRegular size={13} />
                  )}
                  <span>{room.pinned ? t("settings.unpin") : t("settings.pin")}</span>
                </button>

                <button
                  type="button"
                  className={css.dangerGhostBtn}
                  onClick={() => {
                    handleClose();
                    onRequestDeleteRoom();
                  }}
                >
                  <IconTrashOutlineRegular size={13} />
                  <span>{t("settings.delete")}</span>
                </button>
              </div>
            </div>
          ) : (
            <div
              id={`${tabsId}-panel-members`}
              role="tabpanel"
              aria-labelledby={`${tabsId}-members`}
              className={css.membersTabPanel}
            >
              <div className={css.membersToolbar}>
                <span className={css.membersCountText}>
                  {t("settings.members.countSummary", { count: String(members.length) })}
                </span>
                <div className={css.membersToolbarActions}>
                  {members.some((member) => member.status !== "removed") && (
                    <Tooltip
                      label={addMemberDisabledReason ?? t("member.resetAll")}
                      side="bottom"
                      align="end"
                      disabled={!addMemberDisabled || !addMemberDisabledReason}
                    >
                      <button
                        type="button"
                        className={css.resetMembersBtn}
                        disabled={addMemberDisabled}
                        onClick={() => {
                          if (addMemberDisabled) return;
                          handleClose();
                          onRequestResetAllMembers();
                        }}
                      >
                        <IconRefreshOutlineRegular size={12} />
                        <span>{t("member.resetAll")}</span>
                      </button>
                    </Tooltip>
                  )}
                  {canAddMembers && (
                    <Tooltip
                      label={addMemberDisabledReason ?? t("settings.members.add")}
                      side="bottom"
                      align="end"
                      disabled={!addMemberDisabled || !addMemberDisabledReason}
                    >
                      <span className={css.addMemberBtnWrap}>
                        <button
                          type="button"
                          className={css.addMemberBtn}
                          data-group-members-add=""
                          disabled={addMemberDisabled}
                          onClick={() => {
                            if (addMemberDisabled) return;
                            handleClose();
                            onOpenAddMember();
                          }}
                        >
                          <IconPlusOutlineRegular size={12} />
                          <span>{t("settings.members.add")}</span>
                        </button>
                      </span>
                    </Tooltip>
                  )}
                </div>
              </div>

              <div className={css.membersScrollBody}>
                <GroupMemberManagement
                  room={room}
                  members={members}
                  effectiveLeaderMemberId={effectiveLeaderMemberId}
                  sessionList={sessionList}
                  sessionStatuses={sessionStatuses}
                  workspacesSnapshot={workspacesSnapshot}
                  peersByHostId={peersByHostId}
                  reconnectingPeerIds={reconnectingPeerIds}
                  onReconnectPeer={onReconnectPeer}
                  groupStore={groupStore}
                  harnessLabelOf={harnessLabelOf}
                  active={open && activeTab === "members"}
                  hideHeader
                  memberSidebarVisibilitySupported={memberSidebarVisibilitySupported}
                  canAddMembers={canAddMembers}
                  addMemberDisabled={addMemberDisabled}
                  addMemberDisabledReason={addMemberDisabledReason}
                  onOpenAddMember={() => {
                    if (addMemberDisabled) return;
                    handleClose();
                    onOpenAddMember();
                  }}
                  onJumpMemberThread={(member) => {
                    handleClose();
                    onJumpMemberThread(member);
                  }}
                  onRequestRemoveMember={(member) => {
                    handleClose();
                    onRequestRemoveMember(member);
                  }}
                  t={t}
                />
              </div>
            </div>
          )}
        </PortalContainerProvider>
      </div>
    </Menu>
  );
}
