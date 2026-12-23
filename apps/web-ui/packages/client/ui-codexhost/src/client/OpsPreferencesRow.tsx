/** General Settings toggles for the floating quota orb, low-quota reminder, and CLI updates. */
import { useId, useSyncExternalStore, type ReactNode } from "react";
import { SegmentedControl, SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  QUOTA_REMINDER_PRESET_THRESHOLDS,
  normalizeQuotaReminderThreshold,
} from "@codexhost/shared-contracts/constants";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  opsPreferencesStore,
  setCliUpdatesMuted,
  setQuotaOrbHidden,
  setQuotaReminderThreshold,
} from "./ops-preferences-store.ts";
import css from "./OpsPreferencesRow.module.css";

type ThresholdValue = `${(typeof QUOTA_REMINDER_PRESET_THRESHOLDS)[number]}`;

export function OpsPreferencesRow({
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport">): ReactNode {
  const thresholdControlId = useId();
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );

  const thresholdOptions = QUOTA_REMINDER_PRESET_THRESHOLDS.map((preset) => ({
    value: String(preset) as ThresholdValue,
    label: preset === 0 ? t("opsStrip.pref.lowQuotaOff") : `${preset}%`,
  }));

  return (
    <>
      <SettingsRow
        title={t("opsStrip.pref.orbTitle")}
        description={t("opsStrip.pref.orbDescription")}
        control={
          <Switch
            checked={!prefs.quotaOrbHidden}
            label={t("opsStrip.pref.orbTitle")}
            onChange={(checked) => setQuotaOrbHidden(!checked)}
          />
        }
      />
      <SettingsRow
        title={t("opsStrip.pref.lowQuotaTitle")}
        description={t("opsStrip.pref.lowQuotaDescription")}
        controlClassName={css.thresholdSlot}
        data-quota-reminder-control="general"
        control={
          <SegmentedControl<ThresholdValue>
            id={thresholdControlId}
            className={css.thresholdControl}
            label={t("opsStrip.pref.lowQuotaTitle")}
            value={String(prefs.quotaReminderThreshold) as ThresholdValue}
            options={thresholdOptions}
            onChange={(next) => setQuotaReminderThreshold(normalizeQuotaReminderThreshold(next))}
          />
        }
      />
      <SettingsRow
        title={t("opsStrip.pref.cliTitle")}
        description={t("opsStrip.pref.cliDescription")}
        control={
          <Switch
            checked={!prefs.cliUpdatesMuted}
            label={t("opsStrip.pref.cliTitle")}
            onChange={(checked) => setCliUpdatesMuted(!checked)}
          />
        }
      />
    </>
  );
}
