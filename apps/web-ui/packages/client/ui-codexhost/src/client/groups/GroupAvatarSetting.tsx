/** Group avatar setting with an inline monogram / emoji picker for the General settings tab. */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import { SegmentedTabs } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { canConfigureGroupAvatar } from "./derive.ts";
import { GroupAvatarStack, groupAvatarToneStyle } from "./GroupAvatarStack.tsx";
import {
  GROUP_AVATAR_EMOJIS,
  GROUP_AVATAR_MAX_LENGTH,
  GROUP_AVATAR_TONES,
  defaultGroupAvatarMonogramChar,
  groupAvatarMonogramToken,
  normalizeGroupAvatarEmoji,
  normalizeGroupAvatarMonogramChar,
  resolveGroupAvatar,
  type GroupAvatarTone,
} from "./group-avatar.ts";
import { useImeGuard } from "./ime-guard.ts";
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

type PickerMode = "monogram" | "emoji";

/** Return the deepest focused element, piercing open Shadow Roots when mounted inside one. */
function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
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
  const [mode, setMode] = useState<PickerMode>("monogram");
  // `null` follows the saved monogram; a user edit takes over until it is saved or the room changes.
  const [toneDraft, setToneDraft] = useState<GroupAvatarTone | null>(null);
  const [monogramDraft, setMonogramDraft] = useState<string | null>(null);
  const [emojiDraft, setEmojiDraft] = useState("");
  const pickerId = useId();
  const savingRef = useRef(false);
  const opSeqRef = useRef(0);
  const chooseButtonRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(false);
  const roomIdRef = useRef(room.roomId);
  const roomAvatarRef = useRef(room.avatar);
  const notifyRef = useRef(onNotify);
  const translateRef = useRef(t);
  const ime = useImeGuard(`${room.roomId}:${String(pickerOpen)}`);
  const supported = canConfigureGroupAvatar(room);
  const saved = resolveGroupAvatar(room.avatar);
  const savedMonogram = saved?.kind === "monogram" ? saved : undefined;
  const hasCustomAvatar = saved !== undefined;
  const tone = toneDraft ?? savedMonogram?.tone ?? "stone";
  const monogramInput =
    monogramDraft ?? savedMonogram?.value ?? defaultGroupAvatarMonogramChar(room.title) ?? "";
  const monogramChar = normalizeGroupAvatarMonogramChar(monogramInput);
  const monogramInvalid =
    monogramDraft !== null && monogramDraft !== "" && monogramChar === undefined;
  const emoji = normalizeGroupAvatarEmoji(emojiDraft);
  const emojiInvalid = emojiDraft !== "" && emoji === undefined;
  // While the picker is open, the preview shows the valid draft of the active tab.
  const draftAvatar =
    mode === "monogram"
      ? monogramChar !== undefined
        ? groupAvatarMonogramToken(tone, monogramChar)
        : undefined
      : emoji;
  const previewAvatar = pickerOpen && draftAvatar !== undefined ? draftAvatar : room.avatar;

  // Drop user drafts so the picker follows the latest saved avatar again.
  const resetDrafts = useCallback((): void => {
    setToneDraft(null);
    setMonogramDraft(null);
    setEmojiDraft("");
  }, []);

  // Latest room and callbacks for in-flight saves; refs are never written during render.
  useLayoutEffect(() => {
    roomIdRef.current = room.roomId;
    roomAvatarRef.current = room.avatar;
    notifyRef.current = onNotify;
    translateRef.current = t;
  });

  // Restore focus to the choose button when a keyboard action inside the picker closes it.
  useLayoutEffect(() => {
    if (pickerOpen) return;
    const shouldRestore = restoreFocusRef.current;
    restoreFocusRef.current = false;
    if (shouldRestore) chooseButtonRef.current?.focus();
  }, [pickerOpen]);

  useEffect(() => {
    if (open) return;
    restoreFocusRef.current = false;
    setPickerOpen(false);
    setError(null);
  }, [open]);

  useEffect(() => {
    opSeqRef.current += 1;
    savingRef.current = false;
    restoreFocusRef.current = false;
    setPickerOpen(false);
    setSaving(false);
    setError(null);
    setMode("monogram");
    resetDrafts();
  }, [room.roomId, resetDrafts]);

  const commit = useCallback(
    (nextAvatar: string | null): void => {
      if (!supported) return;
      if ((roomAvatarRef.current ?? null) === nextAvatar) {
        restoreFocusRef.current = pickerRef.current?.contains(deepActiveElement(document)) === true;
        setPickerOpen(false);
        setError(null);
        resetDrafts();
        return;
      }
      if (savingRef.current) return;
      const restoreFocusOnClose = pickerRef.current?.contains(deepActiveElement(document)) === true;
      const targetRoomId = roomIdRef.current;
      const opSeq = ++opSeqRef.current;
      savingRef.current = true;
      setSaving(true);
      setError(null);
      void groupStore
        .updateRoom({ roomId: targetRoomId, avatar: nextAvatar })
        .then(() => {
          if (opSeqRef.current !== opSeq || roomIdRef.current !== targetRoomId) return;
          const active = deepActiveElement(document);
          const focusLostInShadowRoot =
            active !== null &&
            active === document.activeElement &&
            active.shadowRoot !== null &&
            active.shadowRoot.activeElement === null;
          if (
            restoreFocusOnClose &&
            (active === null ||
              active === document.body ||
              pickerRef.current?.contains(active) === true ||
              focusLostInShadowRoot)
          ) {
            restoreFocusRef.current = true;
          }
          savingRef.current = false;
          setSaving(false);
          setPickerOpen(false);
          resetDrafts();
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
    [groupStore, resetDrafts, supported],
  );

  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>, apply: () => void): void => {
    if (event.key !== "Enter" || ime.isComposing(event)) return;
    event.preventDefault();
    apply();
  };

  const applyMonogram = (): void => {
    if (monogramChar === undefined) return;
    commit(groupAvatarMonogramToken(tone, monogramChar));
  };

  const applyEmoji = (): void => {
    if (emoji === undefined) return;
    commit(emoji);
  };

  if (!supported) return null;

  return (
    <div className={css.field} data-group-avatar-settings="">
      <span className={css.label}>{t("settings.avatar")}</span>
      <div className={css.avatarRow}>
        <span className={css.avatarPreview}>
          <GroupAvatarStack members={members} avatar={previewAvatar} size="md" />
        </span>
        <button
          ref={chooseButtonRef}
          type="button"
          className={css.avatarChooseBtn}
          aria-expanded={pickerOpen}
          aria-controls={pickerId}
          disabled={saving}
          onClick={() => {
            setError(null);
            restoreFocusRef.current = false;
            if (pickerOpen) {
              setPickerOpen(false);
              return;
            }
            setPickerOpen(true);
            // Without a user draft, open on the tab that matches the saved avatar.
            if (toneDraft === null && monogramDraft === null && emojiDraft === "") {
              setMode(saved?.kind === "emoji" ? "emoji" : "monogram");
            }
          }}
        >
          {saving ? t("settings.avatar.saving") : t("settings.avatar.choose")}
        </button>
      </div>
      {pickerOpen && (
        <div
          ref={pickerRef}
          id={pickerId}
          className={css.avatarPicker}
          role="group"
          aria-label={t("settings.avatar.pickerLabel")}
        >
          <SegmentedTabs<PickerMode>
            label={t("settings.avatar.pickerLabel")}
            value={mode}
            onChange={setMode}
            className={clsx(css.compactTabs, css.avatarModeTabs)}
            items={[
              {
                value: "monogram",
                id: `${pickerId}-tab-monogram`,
                panelId: `${pickerId}-panel-monogram`,
                label: t("settings.avatar.monogram"),
              },
              {
                value: "emoji",
                id: `${pickerId}-tab-emoji`,
                panelId: `${pickerId}-panel-emoji`,
                label: t("settings.avatar.emojiGroup"),
              },
            ]}
          />
          <div
            id={`${pickerId}-panel-monogram`}
            role="tabpanel"
            aria-labelledby={`${pickerId}-tab-monogram`}
            className={css.avatarPanel}
            hidden={mode !== "monogram"}
          >
            <div className={css.avatarToneRow}>
              {GROUP_AVATAR_TONES.map((id) => (
                <button
                  key={id}
                  type="button"
                  className={clsx(css.avatarTone, tone === id && css.avatarToneActive)}
                  style={groupAvatarToneStyle(id)}
                  aria-label={t(`settings.avatar.tone.${id}`)}
                  aria-pressed={tone === id}
                  disabled={saving}
                  onClick={() => {
                    setToneDraft(id);
                    if (monogramChar !== undefined) {
                      commit(groupAvatarMonogramToken(id, monogramChar));
                    }
                  }}
                >
                  {monogramChar ?? ""}
                </button>
              ))}
            </div>
            <div className={css.avatarInputRow}>
              <input
                type="text"
                className={clsx(css.textInput, css.avatarCharInput)}
                value={monogramInput}
                maxLength={GROUP_AVATAR_MAX_LENGTH}
                aria-label={t("settings.avatar.monogramChar")}
                aria-invalid={monogramInvalid}
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                onChange={(event) => setMonogramDraft(event.target.value)}
                onKeyDown={(event) => submitOnEnter(event, applyMonogram)}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
              />
              <button
                type="button"
                className={css.avatarChooseBtn}
                disabled={saving || monogramChar === undefined}
                onClick={applyMonogram}
              >
                {t("settings.avatar.apply")}
              </button>
            </div>
            {monogramInvalid && (
              <div className={css.errorText} role="alert">
                {t("settings.avatar.monogramInvalid")}
              </div>
            )}
          </div>
          <div
            id={`${pickerId}-panel-emoji`}
            role="tabpanel"
            aria-labelledby={`${pickerId}-tab-emoji`}
            className={css.avatarPanel}
            hidden={mode !== "emoji"}
          >
            <div className={css.avatarGrid}>
              {GROUP_AVATAR_EMOJIS.map((item) => {
                const active = room.avatar === item;
                return (
                  <button
                    key={item}
                    type="button"
                    className={clsx(css.avatarOption, active && css.avatarOptionActive)}
                    aria-label={item}
                    aria-pressed={active}
                    disabled={saving}
                    onClick={() => commit(item)}
                  >
                    <span className={css.avatarOptionEmoji}>{item}</span>
                  </button>
                );
              })}
            </div>
            <div className={css.avatarInputRow}>
              <input
                type="text"
                className={css.textInput}
                value={emojiDraft}
                maxLength={GROUP_AVATAR_MAX_LENGTH}
                aria-label={t("settings.avatar.customEmoji")}
                aria-invalid={emojiInvalid}
                placeholder={t("settings.avatar.customEmoji")}
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                onChange={(event) => setEmojiDraft(event.target.value)}
                onKeyDown={(event) => submitOnEnter(event, applyEmoji)}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
              />
              <button
                type="button"
                className={css.avatarChooseBtn}
                disabled={saving || emoji === undefined}
                onClick={applyEmoji}
              >
                {t("settings.avatar.apply")}
              </button>
            </div>
            {emojiInvalid && (
              <div className={css.errorText} role="alert">
                {t("settings.avatar.emojiInvalid")}
              </div>
            )}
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
