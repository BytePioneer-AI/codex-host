/** Group avatar setting with inline emoji / built-in icon picker for the General settings tab. */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { canConfigureGroupAvatar } from "./derive.ts";
import { GroupAvatarGlyph, GroupAvatarStack } from "./GroupAvatarStack.tsx";
import {
  GROUP_AVATAR_EMOJIS,
  GROUP_AVATAR_ICON_IDS,
  groupAvatarIconToken,
  resolveGroupAvatar,
} from "./group-avatar.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupSettingsPopover.module.css";

export interface GroupAvatarSettingProps {
  readonly open: boolean;
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly groupStore: GroupStore;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupAvatarSetting({
  open,
  room,
  members,
  groupStore,
  onNotify,
  t,
}: GroupAvatarSettingProps): ReactNode {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pickerId = useId();
  const savingRef = useRef(false);
  const opSeqRef = useRef(0);
  const roomIdRef = useRef(room.roomId);
  roomIdRef.current = room.roomId;
  const roomAvatarRef = useRef(room.avatar);
  roomAvatarRef.current = room.avatar;
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;
  const translateRef = useRef(t);
  translateRef.current = t;
  const supported = canConfigureGroupAvatar(room);
  const hasCustomAvatar = resolveGroupAvatar(room.avatar) !== undefined;

  useEffect(() => {
    if (open) return;
    setPickerOpen(false);
    setError(null);
  }, [open]);

  useEffect(() => {
    opSeqRef.current += 1;
    savingRef.current = false;
    setPickerOpen(false);
    setSaving(false);
    setError(null);
  }, [room.roomId]);

  const commit = useCallback(
    (nextAvatar: string | null): void => {
      if (!supported) return;
      if ((roomAvatarRef.current ?? null) === nextAvatar) {
        setPickerOpen(false);
        setError(null);
        return;
      }
      if (savingRef.current) return;
      const targetRoomId = roomIdRef.current;
      const opSeq = ++opSeqRef.current;
      savingRef.current = true;
      setSaving(true);
      setError(null);
      void groupStore
        .updateRoom({ roomId: targetRoomId, avatar: nextAvatar })
        .then(() => {
          if (opSeqRef.current !== opSeq || roomIdRef.current !== targetRoomId) return;
          savingRef.current = false;
          setSaving(false);
          setPickerOpen(false);
        })
        .catch((err: unknown) => {
          if (opSeqRef.current !== opSeq || roomIdRef.current !== targetRoomId) return;
          savingRef.current = false;
          setSaving(false);
          const msg = translateRef.current("settings.avatar.saveFailed", {
            message: err instanceof Error ? err.message : String(err),
          });
          setError(msg);
          notifyRef.current(msg);
        });
    },
    [groupStore, supported],
  );

  if (!supported) return null;

  return (
    <div className={css.field} data-group-avatar-settings="">
      <span className={css.label}>{t("settings.avatar")}</span>
      <div className={css.avatarRow}>
        <span className={css.avatarPreview}>
          <GroupAvatarStack members={members} avatar={room.avatar} size="md" />
        </span>
        <button
          type="button"
          className={css.avatarChooseBtn}
          aria-expanded={pickerOpen}
          aria-controls={pickerId}
          disabled={saving}
          onClick={() => {
            setPickerOpen((prev) => !prev);
            setError(null);
          }}
        >
          {saving ? t("settings.avatar.saving") : t("settings.avatar.choose")}
        </button>
      </div>
      {pickerOpen && (
        <div
          id={pickerId}
          className={css.avatarPicker}
          role="group"
          aria-label={t("settings.avatar.pickerLabel")}
        >
          <div className={css.avatarGroupLabel}>{t("settings.avatar.emojiGroup")}</div>
          <div className={css.avatarGrid}>
            {GROUP_AVATAR_EMOJIS.map((emoji) => {
              const active = room.avatar === emoji;
              return (
                <button
                  key={emoji}
                  type="button"
                  className={clsx(css.avatarOption, active && css.avatarOptionActive)}
                  aria-label={emoji}
                  aria-pressed={active}
                  disabled={saving}
                  onClick={() => commit(emoji)}
                >
                  <GroupAvatarGlyph avatar={emoji} size={22} />
                </button>
              );
            })}
          </div>
          <div className={css.avatarGroupLabel}>{t("settings.avatar.iconGroup")}</div>
          <div className={css.avatarGrid}>
            {GROUP_AVATAR_ICON_IDS.map((id) => {
              const token = groupAvatarIconToken(id);
              const active = room.avatar === token;
              return (
                <button
                  key={id}
                  type="button"
                  className={clsx(css.avatarOption, active && css.avatarOptionActive)}
                  aria-label={`${t("settings.avatar.iconGroup")} ${id}`}
                  aria-pressed={active}
                  disabled={saving}
                  onClick={() => commit(token)}
                >
                  <GroupAvatarGlyph avatar={token} size={22} />
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={clsx(css.avatarDefaultOption, !hasCustomAvatar && css.avatarOptionActive)}
            aria-pressed={!hasCustomAvatar}
            disabled={saving}
            onClick={() => commit(null)}
          >
            <GroupAvatarStack members={members} size="xs" />
            <span>{t("settings.avatar.default")}</span>
          </button>
        </div>
      )}
      {error !== null && (
        <div className={css.errorText} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
