/** Lightweight unmasked 384px anchored Group Settings popover. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  AltArrowRightIcon,
  LinkSquareIcon,
  UsersGroupRoundedIcon,
} from "@solar-icons/react/linear";
import {
  MAX_GROUP_AGENT_HOPS,
  resolveGroupMaxAgentHops,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  PortalContainerProvider,
  Switch,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import {
  canConfigureGroupLightweightMode,
  canConfigureGroupRoomAvatar,
  parseGroupMaxAgentHopsInput,
} from "./derive.ts";
import { GroupAvatarPopover } from "./GroupAvatarPopover.tsx";
import { useImeGuard } from "./ime-guard.ts";
import {
  applyPendingReplyPolicy,
  createLatestPolicyQueue,
  resolveReplyPolicySelectionId,
  type LatestPolicyQueue,
  type PendingReplyPolicy,
  type ReplyPolicySelectionId,
} from "./reply-target.ts";
import { buildGroupRoomWindowRoute, openRouteInNewWindow } from "../open-in-new-window.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupSettingsPopover.module.css";

interface RoomPolicyListener {
  readonly onPendingChange: (pending: PendingReplyPolicy | null) => void;
  readonly onError: (error: unknown) => void;
}

interface RoomPolicyQueueEntry {
  readonly queue: LatestPolicyQueue;
  pending: PendingReplyPolicy | null;
  readonly listeners: Set<RoomPolicyListener>;
}

const roomPolicyQueuesByStore = new WeakMap<GroupStore, Map<string, RoomPolicyQueueEntry>>();

function getRoomPolicyMap(groupStore: GroupStore): Map<string, RoomPolicyQueueEntry> {
  let map = roomPolicyQueuesByStore.get(groupStore);
  if (map === undefined) {
    map = new Map();
    roomPolicyQueuesByStore.set(groupStore, map);
  }
  return map;
}

function getOrCreateRoomPolicyEntry(groupStore: GroupStore, roomId: string): RoomPolicyQueueEntry {
  const map = getRoomPolicyMap(groupStore);
  const existing = map.get(roomId);
  if (existing !== undefined) return existing;

  const listeners = new Set<RoomPolicyListener>();
  const entry: RoomPolicyQueueEntry = {
    queue: createLatestPolicyQueue({
      onPendingChange: (next) => {
        entry.pending = next;
        for (const listener of listeners) {
          listener.onPendingChange(next);
        }
        if (next === null && listeners.size === 0 && map.get(roomId) === entry) {
          map.delete(roomId);
        }
      },
      onError: (err) => {
        for (const listener of listeners) {
          listener.onError(err);
        }
      },
    }),
    pending: null,
    listeners,
  };
  map.set(roomId, entry);
  return entry;
}

export interface GroupSettingsContentProps {
  readonly open: boolean;
  readonly embedded?: boolean | undefined;
  readonly flushRef?: MutableRefObject<(() => void) | null> | undefined;
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly effectiveLeaderMemberId?: string | undefined;
  readonly leaderModeSupported: boolean;
  readonly leaderError: string | null;
  readonly onSelectLeader: (nextLeaderId: string | null) => void;
  readonly groupStore: GroupStore;
  readonly addMemberDisabled?: boolean | undefined;
  readonly addMemberDisabledReason?: string | undefined;
  readonly onOpenAddMember: () => void;
  readonly onRequestDeleteRoom: () => void;
  readonly onNotify: (message: string) => void;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export interface GroupSettingsPopoverProps extends Omit<
  GroupSettingsContentProps,
  "embedded" | "flushRef"
> {
  readonly anchor: ReactNode;
}

export function GroupSettingsContent({
  open,
  embedded = false,
  flushRef,
  room,
  members,
  effectiveLeaderMemberId,
  leaderModeSupported,
  leaderError,
  onSelectLeader,
  groupStore,
  onOpenAddMember,
  onRequestDeleteRoom,
  onNotify,
  onClose,
  t,
}: GroupSettingsContentProps): ReactNode {
  const effectiveMaxAgentHops = resolveGroupMaxAgentHops(room);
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

  const [pendingPolicy, setPendingPolicy] = useState<PendingReplyPolicy | null>(
    () => roomPolicyQueuesByStore.get(groupStore)?.get(room.roomId)?.pending ?? null,
  );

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

  const ime = useImeGuard(`${room.roomId}:${String(open)}:${String(advancedOpen)}`);

  useEffect(() => {
    const entry = getOrCreateRoomPolicyEntry(groupStore, room.roomId);
    const listener: RoomPolicyListener = {
      onPendingChange: (next) => setPendingPolicy(next),
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        onNotifyRef.current(translateRef.current("composer.policyUpdateFailed", { message: msg }));
      },
    };
    entry.listeners.add(listener);
    setPendingPolicy(entry.pending);
    return () => {
      entry.listeners.delete(listener);
      const map = roomPolicyQueuesByStore.get(groupStore);
      if (entry.pending === null && entry.listeners.size === 0 && map?.get(room.roomId) === entry) {
        map.delete(room.roomId);
      }
    };
  }, [groupStore, room.roomId]);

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
    const roomChanged = prevRoomIdRef.current !== room.roomId;
    prevRoomIdRef.current = room.roomId;
    if (!roomChanged) return;
    setAvatarPopoverOpen(false);
    setAdvancedOpen(false);
    setNameSavedFlash(false);
    setNameError(null);
    setHopsError(null);
    lastSubmittedTitleRef.current = null;
    lastSubmittedHopsRef.current = null;
  }, [room.roomId]);

  useEffect(
    () => () => {
      if (nameSavedTimerRef.current !== null) {
        window.clearTimeout(nameSavedTimerRef.current);
      }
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

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flushPendingEdits;
    return () => {
      if (flushRef.current === flushPendingEdits) {
        flushRef.current = null;
      }
    };
  }, [flushPendingEdits, flushRef]);

  const prevOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (wasOpen && !open) {
      flushPendingEdits();
      setAvatarPopoverOpen(false);
      setAdvancedOpen(false);
      setNameError(null);
      setHopsError(null);
    }
  }, [open, flushPendingEdits]);

  const handleClose = useCallback((): void => {
    flushPendingEdits();
    setAvatarPopoverOpen(false);
    setAdvancedOpen(false);
    onClose();
  }, [flushPendingEdits, onClose]);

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
    <div
      ref={setPopoverPortalHost}
      className={clsx(css.popover, embedded && css.popoverEmbedded)}
      data-group-settings-popover={embedded ? "embedded" : "general"}
      onClick={(e) => e.stopPropagation()}
    >
      <PortalContainerProvider container={embedded ? null : popoverPortalHost}>
        <div className={clsx(css.generalBody, embedded && css.generalBodyEmbedded)}>
          <div className={css.field}>
            <div className={css.labelRow}>
              <label className={css.label} htmlFor={nameInputId}>
                {t("settings.name")}
              </label>
              <div className={css.labelActions}>
                {nameSavedFlash && (
                  <span className={css.savedBadge} role="status">
                    <IconCheckOutlineRegular size={10} />
                    <span>{t("settings.nameSaved")}</span>
                  </span>
                )}
                {!embedded && canConfigureGroupRoomAvatar(room) && (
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
              {!embedded && canConfigureGroupRoomAvatar(room) && (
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
                        member.status === "active" || member.memberId === effectiveLeaderMemberId,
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
                {t(leaderModeActive ? "settings.leaderMode.hint" : "settings.leaderMode.offHint")}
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

          {leaderModeActive && !room.remote && (
            <div className={css.switchRow}>
              <div className={css.switchCopy}>
                <span className={css.label}>{t("settings.notifyLeader")}</span>
                <div className={css.hint}>{t("settings.notifyLeaderHint")}</div>
              </div>
              <Switch
                checked={room.notifyLeaderOnFailure === true}
                label={t("settings.notifyLeader")}
                onChange={(next) => {
                  void groupStore
                    .updateRoom({ roomId: room.roomId, notifyLeaderOnFailure: next })
                    .catch(() => onNotify(t("settings.notifyLeaderFailed")));
                }}
              />
            </div>
          )}

          {leaderModeActive && canConfigureGroupLightweightMode(room) && (
            <div className={css.switchRow} data-group-lightweight-row="">
              <div className={css.switchCopy}>
                <span className={css.label}>{t("editor.lightweightMode")}</span>
                <div className={css.hint}>{t("editor.lightweightModeDesc")}</div>
              </div>
              <Switch
                checked={room.lightweightMode === true}
                label={t("editor.lightweightMode")}
                onChange={(next) => {
                  void groupStore
                    .updateRoom({ roomId: room.roomId, lightweightMode: next })
                    .catch((err: unknown) => {
                      onNotify(
                        t("settings.lightweightMode.updateFailed", {
                          message: err instanceof Error ? err.message : String(err),
                        }),
                      );
                    });
                }}
              />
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
                  className={clsx(css.disclosureChevron, advancedOpen && css.disclosureChevronOpen)}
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

            <div
              className={css.disclosureCollapse}
              data-open={advancedOpen ? "true" : "false"}
              aria-hidden={!advancedOpen}
              inert={!advancedOpen || undefined}
            >
              <div className={css.disclosureCollapseInner}>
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
                        const targetRoomId = room.roomId;
                        getOrCreateRoomPolicyEntry(groupStore, targetRoomId).queue.select(
                          next,
                          savedPolicyId,
                          async (patch) => {
                            await groupStore.updateRoom({ roomId: targetRoomId, ...patch });
                          },
                        );
                      }}
                    />
                    {isDefaultSyncedWithLeader && (
                      <div className={css.hint}>{t("settings.unmentioned.followsLeaderHint")}</div>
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
              </div>
            </div>
          </div>

          {!embedded && (
            <>
              <div className={css.divider} />

              <button
                type="button"
                className={css.membersEntryBtn}
                data-group-members-manage=""
                onClick={() => {
                  handleClose();
                  onOpenAddMember();
                }}
              >
                <span className={css.membersEntryLeft}>
                  <UiIcon icon={UsersGroupRoundedIcon} size={14} className={css.membersEntryIcon} />
                  <span className={css.membersEntryLabel}>{t("settings.members.manageEntry")}</span>
                  <span className={css.membersEntryCount}>{members.length}</span>
                </span>
                <span className={css.membersEntryRight}>
                  <span>{t("settings.members.manageAction")}</span>
                  <UiIcon icon={AltArrowRightIcon} size={14} />
                </span>
              </button>
            </>
          )}
        </div>

        <div className={clsx(css.footer, embedded && css.footerEmbedded)}>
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
            {room.pinned ? <IconPinFillRegular size={13} /> : <IconPinOutlineRegular size={13} />}
            <span>{room.pinned ? t("settings.unpin") : t("settings.pin")}</span>
          </button>

          <button
            type="button"
            className={css.pinBtn}
            onClick={() => {
              handleClose();
              void openRouteInNewWindow(buildGroupRoomWindowRoute(room.roomId), room.title).then(
                (result) => {
                  if (!result.ok) {
                    onNotify(t("settings.openInNewWindowFailed", { message: result.error }));
                  }
                },
              );
            }}
          >
            <UiIcon icon={LinkSquareIcon} size={13} />
            <span>{t("settings.openInNewWindow")}</span>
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
      </PortalContainerProvider>
    </div>
  );
}

export function GroupSettingsPopover({
  open,
  anchor,
  onClose,
  ...rest
}: GroupSettingsPopoverProps): ReactNode {
  const flushRef = useRef<(() => void) | null>(null);
  const handleMenuClose = useCallback((): void => {
    flushRef.current?.();
    onClose();
  }, [onClose]);

  return (
    <Menu
      open={open}
      onClose={handleMenuClose}
      align="end"
      portal
      listClassName={css.menuSurface}
      anchor={anchor}
    >
      <GroupSettingsContent open={open} onClose={onClose} flushRef={flushRef} {...rest} />
    </Menu>
  );
}
