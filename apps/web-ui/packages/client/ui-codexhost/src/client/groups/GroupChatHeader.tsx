/** Two-row compact Group Chat header: identity + actions on row 1, direct-jump member status pills on row 2. */
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  MAX_GROUP_AGENT_HOPS,
  type GroupMember,
  type GroupRoom,
  type GroupUnmentionedPolicy,
} from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  Button,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  Modal,
  Switch,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { deriveMemberRuntimeStatus, isValidGroupHandle, visibleRoomMembers } from "./derive.ts";
import { GroupAvatarStack, MemberAvatar } from "./GroupAvatarStack.tsx";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupChatHeaderProps {
  readonly room: GroupRoom;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly groupStore: GroupStore;
  readonly onOpenAddMember: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function PauseIcon({ paused }: { paused: boolean }): ReactNode {
  return paused ? (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M5 3.5L13 8L5 12.5V3.5Z" />
    </svg>
  ) : (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="4" y="3.5" width="2.8" height="9" rx="0.9" />
      <rect x="9.2" y="3.5" width="2.8" height="9" rx="0.9" />
    </svg>
  );
}

export function GroupChatHeader({
  room,
  sessionList,
  sessionStatuses,
  groupStore,
  onOpenAddMember,
  t,
}: GroupChatHeaderProps): ReactNode {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState(room.title);
  const [hopsDraft, setHopsDraft] = useState(String(room.maxAgentHops));
  const [openMemberMenuId, setOpenMemberMenuId] = useState<string | null>(null);
  const [editingMember, setEditingMember] = useState<GroupMember | null>(null);
  const [editHandle, setEditHandle] = useState("");
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editNote, setEditNote] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [savingMember, setSavingMember] = useState(false);
  const [removingMember, setRemovingMember] = useState<GroupMember | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);

  useEffect(() => {
    setNameDraft(room.title);
    setHopsDraft(String(room.maxAgentHops));
  }, [room.title, room.maxAgentHops]);

  const members = visibleRoomMembers(room);
  const workspaceName = workspaceTitleOf(room.defaultCwd) || room.defaultCwd;

  const saveRoomName = (): void => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === room.title) return;
    void groupStore.updateRoom({ roomId: room.roomId, title: trimmed }).catch(() => undefined);
  };

  const commitHops = (): void => {
    const parsed = Number.parseInt(hopsDraft, 10);
    if (!Number.isFinite(parsed)) {
      setHopsDraft(String(room.maxAgentHops));
      return;
    }
    const clamped = Math.max(1, Math.min(MAX_GROUP_AGENT_HOPS, parsed));
    setHopsDraft(String(clamped));
    if (clamped !== room.maxAgentHops) {
      void groupStore
        .updateRoom({ roomId: room.roomId, maxAgentHops: clamped })
        .catch(() => undefined);
    }
  };

  const startEditMember = (member: GroupMember): void => {
    setOpenMemberMenuId(null);
    setEditingMember(member);
    setEditHandle(member.handle);
    setEditDisplayName(member.displayName);
    setEditNote(member.note ?? "");
    setEditError(null);
  };

  const saveMemberEdits = async (): Promise<void> => {
    if (!editingMember || savingMember) return;
    const normalizedHandle = editHandle.trim().toLowerCase();
    if (!isValidGroupHandle(normalizedHandle)) {
      setEditError(t("member.handleInvalid"));
      return;
    }
    const dup = members.some(
      (m) => m.memberId !== editingMember.memberId && m.handle === normalizedHandle,
    );
    if (dup) {
      setEditError(t("member.handleDuplicate", { handle: normalizedHandle }));
      return;
    }
    setSavingMember(true);
    setEditError(null);
    try {
      await groupStore.updateMember({
        roomId: room.roomId,
        memberId: editingMember.memberId,
        handle: normalizedHandle,
        displayName: editDisplayName.trim() || editingMember.displayName,
        note: editNote.trim(),
      });
      setEditingMember(null);
    } catch (err: unknown) {
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMember(false);
    }
  };

  const confirmRemoveMember = async (): Promise<void> => {
    if (!removingMember || removingBusy) return;
    setRemovingBusy(true);
    try {
      await groupStore.removeMember(room.roomId, removingMember.memberId);
      setRemovingMember(null);
    } finally {
      setRemovingBusy(false);
    }
  };

  return (
    <header className={css.header} data-window-drag>
      <div className={css.headerRow1}>
        <div className={css.headerIdentity}>
          <GroupAvatarStack members={room.members} size="md" />
          <div className={css.headerTitleBlock}>
            <h1 className={css.roomTitle} title={room.title}>
              {room.title}
            </h1>
            <span
              className={css.workspacePill}
              title={t("header.workspace", { name: room.defaultCwd })}
            >
              {workspaceName}
            </span>
            {room.relayPaused && (
              <span className={css.pausedBadge}>{t("header.relayPausedBadge")}</span>
            )}
          </div>
        </div>

        <div className={css.headerActions}>
          <Tooltip label={t("header.addMember")} side="bottom">
            <button
              type="button"
              className={css.headerActionBtn}
              aria-label={t("header.addMember")}
              onClick={onOpenAddMember}
            >
              <IconPlusOutlineRegular size={13} />
              <span className={css.actionBtnLabel}>{t("header.addMember")}</span>
            </button>
          </Tooltip>

          <Tooltip
            label={room.relayPaused ? t("header.resumeRelay") : t("header.pauseRelay")}
            side="bottom"
          >
            <button
              type="button"
              className={clsx(css.headerActionBtn, room.relayPaused && css.headerActionBtnActive)}
              aria-label={room.relayPaused ? t("header.resumeRelay") : t("header.pauseRelay")}
              aria-pressed={room.relayPaused}
              onClick={() => {
                void groupStore
                  .updateRoom({ roomId: room.roomId, relayPaused: !room.relayPaused })
                  .catch(() => undefined);
              }}
            >
              <PauseIcon paused={room.relayPaused} />
              <span className={css.actionBtnLabel}>
                {room.relayPaused ? t("header.resumeRelay") : t("header.pauseRelay")}
              </span>
            </button>
          </Tooltip>

          <Menu
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            align="end"
            portal
            anchor={
              <Tooltip label={t("header.settings")} side="bottom">
                <button
                  type="button"
                  className={clsx(css.headerActionBtn, css.headerIconOnlyBtn)}
                  aria-label={t("header.settings")}
                  aria-expanded={settingsOpen}
                  onClick={() => setSettingsOpen((prev) => !prev)}
                >
                  <IconSettingsOutlineRegular size={14} />
                </button>
              </Tooltip>
            }
          >
            <div className={css.settingsPopover} onClick={(e) => e.stopPropagation()}>
              <div className={css.settingsTitle}>{t("settings.title")}</div>

              <div className={css.settingsField}>
                <span className={css.settingsLabel}>{t("settings.name")}</span>
                <div className={css.settingsNameRow}>
                  <input
                    type="text"
                    className={css.settingsInput}
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        saveRoomName();
                      }
                    }}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={nameDraft.trim() === "" || nameDraft.trim() === room.title}
                    onClick={saveRoomName}
                  >
                    {t("save")}
                  </Button>
                </div>
              </div>

              <div className={css.settingsField}>
                <span className={css.settingsLabel}>{t("settings.unmentioned")}</span>
                <select
                  className={css.settingsSelect}
                  value={room.unmentionedPolicy}
                  onChange={(e) => {
                    const next = e.target.value as GroupUnmentionedPolicy;
                    void groupStore
                      .updateRoom({ roomId: room.roomId, unmentionedPolicy: next })
                      .catch(() => undefined);
                  }}
                >
                  <option value="none">{t("settings.unmentioned.none")}</option>
                  <option value="last_speaker">{t("settings.unmentioned.last_speaker")}</option>
                  <option value="all">{t("settings.unmentioned.all")}</option>
                </select>
              </div>

              <div className={css.settingsSwitchRow}>
                <span className={css.settingsLabel}>{t("settings.allowAgentMentions")}</span>
                <Switch
                  checked={room.allowAgentMentions}
                  label={t("settings.allowAgentMentions")}
                  onChange={(next) => {
                    void groupStore
                      .updateRoom({ roomId: room.roomId, allowAgentMentions: next })
                      .catch(() => undefined);
                  }}
                />
              </div>

              <div className={css.settingsHopsRow}>
                <span className={css.settingsLabel}>{t("settings.maxAgentHops")}</span>
                <input
                  type="number"
                  min={1}
                  max={MAX_GROUP_AGENT_HOPS}
                  className={css.hopsInput}
                  value={hopsDraft}
                  onChange={(e) => setHopsDraft(e.target.value)}
                  onBlur={commitHops}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitHops();
                    }
                  }}
                />
              </div>

              <div className={css.settingsDivider} />

              <div className={css.settingsFooterActions}>
                <Button
                  variant="outline"
                  size="sm"
                  icon={
                    room.pinned ? (
                      <IconPinFillRegular size={13} />
                    ) : (
                      <IconPinOutlineRegular size={13} />
                    )
                  }
                  onClick={() => {
                    void groupStore
                      .updateRoom({ roomId: room.roomId, pinned: !room.pinned })
                      .catch(() => undefined);
                  }}
                >
                  {room.pinned ? t("settings.unpin") : t("settings.pin")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className={css.dangerTextBtn}
                  icon={<IconTrashOutlineRegular size={13} />}
                  onClick={() => {
                    setSettingsOpen(false);
                    groupStore.openDeleteModal(room.roomId);
                  }}
                >
                  {t("settings.delete")}
                </Button>
              </div>
            </div>
          </Menu>
        </div>
      </div>

      {/* Row 2: Member Status Pills */}
      <div className={css.memberStrip} role="list">
        {members.map((member) => {
          const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
          const statusClass = {
            running: css.statusRunning,
            "needs-you": css.statusNeedsYou,
            idle: css.statusIdle,
            muted: css.statusMuted,
          }[runtime.status];
          const statusLabel = t(`member.status.${runtime.status}`);

          return (
            <div
              key={member.memberId}
              role="listitem"
              className={clsx(
                css.memberPill,
                runtime.status === "muted" && css.memberPillMuted,
                runtime.status === "needs-you" && css.memberPillNeedsYou,
              )}
              data-group-member-pill={member.handle}
            >
              <Tooltip
                label={`${t("member.jumpTooltip", { name: member.displayName })} · ${statusLabel}`}
                side="bottom"
              >
                <button
                  type="button"
                  className={css.memberPillJump}
                  onClick={() => groupStore.jumpToMemberThread(room.roomId, member.threadId)}
                >
                  <MemberAvatar member={member} size={20} />
                  <span className={css.memberPillName}>{member.displayName}</span>
                  <span className={css.memberPillHandle}>@{member.handle}</span>
                  <span className={clsx(css.statusDot, statusClass)} aria-label={statusLabel} />
                </button>
              </Tooltip>

              <Menu
                open={openMemberMenuId === member.memberId}
                onClose={() => setOpenMemberMenuId(null)}
                align="end"
                dense
                portal
                anchor={
                  <button
                    type="button"
                    className={css.memberPillMenuBtn}
                    aria-label={t("member.menu", { name: member.displayName })}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMemberMenuId((prev) =>
                        prev === member.memberId ? null : member.memberId,
                      );
                    }}
                  >
                    <IconEllipsisOutlineRegular size={12} />
                  </button>
                }
              >
                <MenuItemButton
                  onClick={() => {
                    setOpenMemberMenuId(null);
                    groupStore.jumpToMemberThread(room.roomId, member.threadId);
                  }}
                >
                  {t("member.openThread")}
                </MenuItemButton>
                <MenuItemButton
                  onClick={() => {
                    setOpenMemberMenuId(null);
                    void groupStore
                      .updateMember({
                        roomId: room.roomId,
                        memberId: member.memberId,
                        status: member.status === "muted" ? "active" : "muted",
                      })
                      .catch(() => undefined);
                  }}
                >
                  {member.status === "muted" ? t("member.unmute") : t("member.mute")}
                </MenuItemButton>
                <MenuItemButton
                  icon={<IconEditOutlineRegular size={13} />}
                  onClick={() => startEditMember(member)}
                >
                  {t("member.edit")}
                </MenuItemButton>
                <MenuItemButton
                  separatorBefore
                  className={css.dangerTextBtn}
                  icon={<IconTrashOutlineRegular size={13} />}
                  onClick={() => {
                    setOpenMemberMenuId(null);
                    setRemovingMember(member);
                  }}
                >
                  {t("member.remove")}
                </MenuItemButton>
              </Menu>
            </div>
          );
        })}
      </div>

      {/* Edit Member Modal */}
      <Modal
        open={editingMember !== null}
        onClose={() => {
          if (!savingMember) setEditingMember(null);
        }}
        title={t("member.editTitle")}
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={savingMember}
              onClick={() => setEditingMember(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={savingMember}
              onClick={() => void saveMemberEdits()}
            >
              {t("save")}
            </Button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label className={css.settingsField}>
            <span className={css.settingsLabel}>{t("member.displayNameLabel")}</span>
            <input
              type="text"
              className={css.settingsInput}
              value={editDisplayName}
              onChange={(e) => setEditDisplayName(e.target.value)}
            />
          </label>
          <label className={css.settingsField}>
            <span className={css.settingsLabel}>{t("member.handleLabel")}</span>
            <input
              type="text"
              className={css.settingsInput}
              value={editHandle}
              onChange={(e) => {
                setEditHandle(e.target.value.toLowerCase());
                setEditError(null);
              }}
            />
            <span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>
              {t("member.handleHint")}
            </span>
          </label>
          <label className={css.settingsField}>
            <span className={css.settingsLabel}>{t("member.noteLabel")}</span>
            <input
              type="text"
              className={css.settingsInput}
              placeholder={t("member.notePlaceholder")}
              value={editNote}
              onChange={(e) => setEditNote(e.target.value)}
            />
          </label>
          {editError !== null && (
            <div
              style={{ fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}
              role="alert"
            >
              {editError}
            </div>
          )}
        </div>
      </Modal>

      {/* Remove Member Confirmation Modal */}
      <Modal
        open={removingMember !== null}
        onClose={() => {
          if (!removingBusy) setRemovingMember(null);
        }}
        title={removingMember ? t("member.removeTitle", { name: removingMember.displayName }) : ""}
        description={
          removingMember ? t("member.removeDesc", { name: removingMember.displayName }) : undefined
        }
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={removingBusy}
              onClick={() => setRemovingMember(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={css.dangerTextBtn}
              disabled={removingBusy}
              onClick={() => void confirmRemoveMember()}
            >
              {t("member.removeConfirm")}
            </Button>
          </>
        }
      />
    </header>
  );
}
