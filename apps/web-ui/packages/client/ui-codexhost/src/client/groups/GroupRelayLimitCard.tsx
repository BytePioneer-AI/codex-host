/**
 * Non-blocking compact floating card above the Group Chat composer for adjusting the per-round
 * auto-@ relay limit (`maxAgentHops`) when relay hits its cap.
 * Visual and interaction cues adapted from PickUI (`affectui-popover`, `coss-ui-popover`,
 * `tuffui-segmented-control`) using project CSS Modules and `--dsw-*` tokens.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  MAX_GROUP_AGENT_HOPS,
  resolveGroupMaxAgentHops,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconWarningOutlineRegular, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { parseGroupMaxAgentHopsInput } from "./derive.ts";
import type { GroupRelayLimitNoticeInfo } from "./group-system-notice.ts";
import { useImeGuard } from "./ime-guard.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupRelayLimitCard.module.css";

import type { GroupRelayLimitPopupController } from "./relay-limit-popup.ts";

export { useGroupRelayLimitPopup } from "./relay-limit-popup.ts";

const RELAY_LIMIT_PRESETS: readonly number[] = [10, 20, 50, 0];

export interface GroupRelayLimitCardProps {
  readonly popup: GroupRelayLimitPopupController;
  readonly room: GroupRoom;
  readonly groupStore: GroupStore;
  readonly t: TranslateNS<"codexhostGroups">;
}

function formatPopupSummary(
  notice: GroupRelayLimitNoticeInfo | null,
  fallbackLimit: number,
  t: TranslateNS<"codexhostGroups">,
): string {
  if (notice?.reason === "hop") {
    return notice.limit === 1
      ? t("relayLimitPopup.summaryHopOne")
      : t("relayLimitPopup.summaryHop", { limit: String(notice.limit) });
  }
  const limit = notice?.limit ?? Math.max(1, fallbackLimit);
  if (notice?.requested === 1) {
    return t("relayLimitPopup.summaryBudgetOne", { limit: String(limit) });
  }
  if (notice?.requested !== undefined && notice.requested > 1) {
    return t("relayLimitPopup.summaryBudget", {
      limit: String(limit),
      requested: String(notice.requested),
    });
  }
  return t("relayLimitPopup.summaryBudgetGeneric", { limit: String(limit) });
}

export function GroupRelayLimitCard({
  popup,
  room,
  groupStore,
  t,
}: GroupRelayLimitCardProps): ReactNode {
  const { open, notice, dismiss: onClose } = popup;
  const inputId = useId();
  const titleId = useId();
  const effectiveMaxHops = resolveGroupMaxAgentHops(room);
  const [draft, setDraft] = useState<string>(() => String(effectiveMaxHops));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const mountedRoomIdRef = useRef(room.roomId);
  mountedRoomIdRef.current = room.roomId;
  const ime = useImeGuard();

  useEffect(() => {
    if (!open) return;
    setDraft(String(effectiveMaxHops));
    setError(null);
  }, [open, room.roomId, effectiveMaxHops]);

  const parsedDraft = parseGroupMaxAgentHopsInput(draft);

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    const parsed = parseGroupMaxAgentHopsInput(draft);
    if (parsed === null) {
      setError(t("relayLimitPopup.invalidRange", { max: String(MAX_GROUP_AGENT_HOPS) }));
      return;
    }
    const targetRoomId = room.roomId;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await groupStore.updateRoom({
        roomId: targetRoomId,
        maxAgentHops: parsed,
        relayPaused: false,
      });
      if (mountedRoomIdRef.current === targetRoomId) {
        onClose();
      }
    } catch (err: unknown) {
      if (mountedRoomIdRef.current === targetRoomId) {
        const message = err instanceof Error && err.message ? err.message : String(err);
        setError(t("relayLimitPopup.saveFailed", { message }));
      }
    } finally {
      savingRef.current = false;
      if (mountedRoomIdRef.current === targetRoomId) {
        setSaving(false);
      }
    }
  }, [draft, groupStore, onClose, room.roomId, t]);

  if (!open) return null;

  const summary = formatPopupSummary(notice, effectiveMaxHops, t);

  return (
    <div className={css.dock} data-group-relay-limit-popup="">
      <div className={css.dockInner}>
        <section className={css.card} role="region" aria-labelledby={titleId}>
          <div className={css.header}>
            <span className={css.warnBadge} aria-hidden="true">
              <IconWarningOutlineRegular size={14} />
            </span>
            <div className={css.headerCopy}>
              <div id={titleId} className={css.title}>
                {t("relayLimitPopup.title")}
              </div>
              <p className={css.summary}>{summary}</p>
            </div>
            <button
              type="button"
              className={css.closeBtn}
              aria-label={t("close")}
              data-group-relay-limit-close=""
              onClick={onClose}
            >
              <UiIcon icon={Cancel01Icon} size={14} />
            </button>
          </div>

          <div className={css.controlsRow}>
            <label className={css.fieldLabel} htmlFor={inputId}>
              {t("settings.maxAgentHops")}
            </label>
            <div className={css.controlsGroup}>
              <div
                className={css.presetGroup}
                role="group"
                aria-label={t("relayLimitPopup.presetGroupAria")}
              >
                {RELAY_LIMIT_PRESETS.map((preset) => {
                  const active = parsedDraft === preset;
                  const label =
                    preset === 0 ? t("relayLimitPopup.presetUnlimited") : String(preset);
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={clsx(css.presetBtn, active && css.presetBtnActive)}
                      aria-pressed={active}
                      disabled={saving}
                      data-group-relay-limit-preset={String(preset)}
                      onClick={() => {
                        setDraft(String(preset));
                        setError(null);
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <div className={css.inputActionGroup}>
                <input
                  id={inputId}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={MAX_GROUP_AGENT_HOPS}
                  aria-label={t("relayLimitPopup.limitInputAria")}
                  className={css.numberInput}
                  disabled={saving}
                  value={draft}
                  data-group-relay-limit-input=""
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setError(null);
                  }}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onBlur={ime.onBlur}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !ime.isComposing(event)) {
                      event.preventDefault();
                      void handleSave();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      onClose();
                    }
                  }}
                />
                <Button
                  variant="tinted"
                  size="sm"
                  disabled={saving || parsedDraft === null}
                  data-group-relay-limit-save=""
                  onClick={() => {
                    void handleSave();
                  }}
                >
                  {saving ? t("relayLimitPopup.saving") : t("relayLimitPopup.save")}
                </Button>
              </div>
            </div>
          </div>

          {error !== null && (
            <div className={css.errorText} role="alert" data-group-relay-limit-error="">
              {error}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
