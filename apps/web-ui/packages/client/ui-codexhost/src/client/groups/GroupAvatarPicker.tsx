/** Compact Group Chat avatar selector inside GroupSettingsPopover (mosaic, classic stack, 18 presets). */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  BUILTIN_GROUP_AVATAR_OTTER_IDS,
  BUILTIN_GROUP_AVATAR_STUDIO_IDS,
  resolveGroupRoomAvatar,
  type BuiltinGroupAvatarId,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupMember, GroupRoom, GroupRoomAvatar } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  groupAvatarUrl,
  IconCheckOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import type { GroupsLocaleKey } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupAvatarPicker.module.css";

const PRESET_LABEL_KEYS: Readonly<Record<BuiltinGroupAvatarId, GroupsLocaleKey>> = {
  "otter-core-dev": "settings.avatar.preset.coreDev",
  "otter-design-studio": "settings.avatar.preset.designStudio",
  "otter-architecture": "settings.avatar.preset.architecture",
  "otter-release-ops": "settings.avatar.preset.releaseOps",
  "otter-research": "settings.avatar.preset.research",
  "otter-brainstorm": "settings.avatar.preset.brainstorm",
  "otter-oncall-patrol": "settings.avatar.preset.oncallPatrol",
  "otter-qa-debug": "settings.avatar.preset.qaDebug",
  "otter-team-lounge": "settings.avatar.preset.teamLounge",
  "studio-core-dev": "settings.avatar.preset.coreDev",
  "studio-design-studio": "settings.avatar.preset.designStudio",
  "studio-architecture": "settings.avatar.preset.architecture",
  "studio-release-ops": "settings.avatar.preset.releaseOps",
  "studio-research": "settings.avatar.preset.research",
  "studio-brainstorm": "settings.avatar.preset.brainstorm",
  "studio-oncall-patrol": "settings.avatar.preset.oncallPatrol",
  "studio-qa-debug": "settings.avatar.preset.qaDebug",
  "studio-team-lounge": "settings.avatar.preset.teamLounge",
};

export interface GroupAvatarPickerProps {
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly groupStore: GroupStore;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupAvatarPicker({
  room,
  members,
  groupStore,
  onNotify,
  t,
}: GroupAvatarPickerProps): ReactNode {
  const savedAvatar = resolveGroupRoomAvatar(room.avatar);
  const [pendingAvatar, setPendingAvatar] = useState<GroupRoomAvatar | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const activeRoomIdRef = useRef(room.roomId);
  activeRoomIdRef.current = room.roomId;
  const requestSeqRef = useRef(0);
  const savedTimerRef = useRef<number | null>(null);
  const translateRef = useRef(t);
  translateRef.current = t;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  useEffect(() => {
    requestSeqRef.current += 1;
    setPendingAvatar(null);
    setSavedFlash(false);
    setErrorText(null);
  }, [room.roomId]);

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    },
    [],
  );

  const selectedAvatar = pendingAvatar ?? savedAvatar;

  const triggerSavedFlash = useCallback((): void => {
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
    }
    setSavedFlash(true);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      setSavedFlash(false);
    }, 1800);
  }, []);

  const selectAvatar = useCallback(
    (nextAvatar: GroupRoomAvatar): void => {
      if (nextAvatar === selectedAvatar) return;
      const targetRoomId = activeRoomIdRef.current;
      const reqSeq = ++requestSeqRef.current;
      setPendingAvatar(nextAvatar);
      setErrorText(null);

      void groupStore
        .updateRoom({ roomId: targetRoomId, avatar: nextAvatar })
        .then(() => {
          if (activeRoomIdRef.current !== targetRoomId || requestSeqRef.current !== reqSeq) return;
          setPendingAvatar(null);
          triggerSavedFlash();
        })
        .catch((err: unknown) => {
          if (activeRoomIdRef.current !== targetRoomId || requestSeqRef.current !== reqSeq) return;
          setPendingAvatar(null);
          const msg = translateRef.current("settings.avatar.saveFailed", {
            message: err instanceof Error ? err.message : String(err),
          });
          setErrorText(msg);
          onNotifyRef.current(msg);
        });
    },
    [groupStore, selectedAvatar, triggerSavedFlash],
  );

  const renderPresetGrid = (
    ids: readonly BuiltinGroupAvatarId[],
    seriesLabel: string,
    seriesKey: "otter" | "studio",
  ): ReactNode => (
    <div className={css.subGroup}>
      <span className={css.subLabel}>{seriesLabel}</span>
      <div
        className={css.presetGrid}
        role="group"
        aria-label={seriesLabel}
        data-group-avatar-series={seriesKey}
      >
        {ids.map((id) => {
          const ref: GroupRoomAvatar = `builtin:${id}`;
          const active = selectedAvatar === ref;
          const label = t(PRESET_LABEL_KEYS[id]);
          const src = groupAvatarUrl(ref);
          return (
            <Tooltip key={id} label={label} side="top">
              <button
                type="button"
                className={clsx(css.presetBtn, active && css.presetBtnActive)}
                aria-label={`${seriesLabel} · ${label}`}
                aria-pressed={active}
                data-group-avatar-option={ref}
                onClick={() => selectAvatar(ref)}
              >
                <img
                  src={src}
                  alt=""
                  className={css.presetImg}
                  draggable={false}
                  loading="lazy"
                  decoding="async"
                />
                {active && (
                  <span className={css.presetCheck} aria-hidden="true">
                    <IconCheckOutlineRegular size={8} />
                  </span>
                )}
              </button>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className={css.section} data-group-avatar-picker="">
      <div className={css.headerRow}>
        <span className={css.label}>{t("settings.avatar")}</span>
        {savedFlash && (
          <span className={css.savedBadge} role="status">
            <IconCheckOutlineRegular size={10} />
            <span>{t("settings.nameSaved")}</span>
          </span>
        )}
      </div>

      <div className={css.subGroup}>
        <span className={css.subLabel}>{t("settings.avatar.group.auto")}</span>
        <div
          className={css.modeGrid}
          role="group"
          aria-label={t("settings.avatar.group.auto")}
          data-group-avatar-series="auto"
        >
          <button
            type="button"
            className={clsx(css.modeCard, selectedAvatar === "mosaic" && css.modeCardActive)}
            aria-pressed={selectedAvatar === "mosaic"}
            data-group-avatar-option="mosaic"
            onClick={() => selectAvatar("mosaic")}
          >
            <span className={css.modePreview}>
              <GroupAvatarStack members={members} avatar="mosaic" size="sm" />
            </span>
            <span className={css.modeTitle}>{t("settings.avatar.mode.mosaic")}</span>
          </button>

          <button
            type="button"
            className={clsx(css.modeCard, selectedAvatar === "stack" && css.modeCardActive)}
            aria-pressed={selectedAvatar === "stack"}
            data-group-avatar-option="stack"
            onClick={() => selectAvatar("stack")}
          >
            <span className={css.modePreview}>
              <GroupAvatarStack members={members} avatar="stack" size="xs" />
            </span>
            <span className={css.modeTitle}>{t("settings.avatar.mode.stack")}</span>
          </button>
        </div>
      </div>

      {renderPresetGrid(BUILTIN_GROUP_AVATAR_OTTER_IDS, t("settings.avatar.group.otter"), "otter")}
      {renderPresetGrid(
        BUILTIN_GROUP_AVATAR_STUDIO_IDS,
        t("settings.avatar.group.studio"),
        "studio",
      )}

      {errorText !== null && (
        <div className={css.errorText} role="alert" data-group-avatar-error="">
          {errorText}
        </div>
      )}
    </div>
  );
}
