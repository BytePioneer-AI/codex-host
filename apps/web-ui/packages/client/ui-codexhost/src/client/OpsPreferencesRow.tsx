/** General Settings for title generation, the quota orb and CLI update reminders. */
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { SelectField, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  opsPreferencesStore,
  setCliUpdatesMuted,
  setQuotaOrbHidden,
} from "./ops-preferences-store.ts";
import css from "./OpsPreferencesRow.module.css";

export function OpsPreferencesRow({
  t,
  titleSettings,
}: PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport"> & {
    titleSettings: ConfigForm<{ policy: string }>;
  }): ReactNode {
  const snapshot = useSyncExternalStore(
    (listener) => titleSettings.subscribe(listener),
    () => titleSettings.getSnapshot(),
  );
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const policies = ["all", "preferNative", "codexOnly"] as const;
  const policy = policies.find((value) => value === snapshot.value?.policy) ?? "all";
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );

  return (
    <div className={css.group}>
      {snapshot.status !== "unavailable" && (
        <div className={css.row}>
          <div className={css.text}>
            <div className={css.title}>{t("threadTitles.label")}</div>
            <div className={css.description}>{t(`threadTitles.${policy}.description`)}</div>
            {failed && (
              <div role="alert" className={css.description}>
                {t("threadTitles.failed")}
              </div>
            )}
          </div>
          <SelectField
            className={css.titlePolicy}
            ariaLabel={t("threadTitles.label")}
            align="end"
            value={policy}
            disabled={saving || snapshot.status !== "ready" || !snapshot.writable}
            options={policies.map((value) => ({ value, label: t(`threadTitles.${value}`) }))}
            onChange={async (next) => {
              setSaving(true);
              setFailed(false);
              try {
                setFailed(!(await titleSettings.set("policy", next)));
              } catch {
                setFailed(true);
              } finally {
                setSaving(false);
              }
            }}
          />
        </div>
      )}
      <div className={css.row}>
        <div className={css.text}>
          <div className={css.title}>{t("opsStrip.pref.orbTitle")}</div>
          <div className={css.description}>{t("opsStrip.pref.orbDescription")}</div>
        </div>
        <Switch
          checked={!prefs.quotaOrbHidden}
          label={t("opsStrip.pref.orbTitle")}
          onChange={(checked) => setQuotaOrbHidden(!checked)}
        />
      </div>
      <div className={css.row}>
        <div className={css.text}>
          <div className={css.title}>{t("opsStrip.pref.cliTitle")}</div>
          <div className={css.description}>{t("opsStrip.pref.cliDescription")}</div>
        </div>
        <Switch
          checked={!prefs.cliUpdatesMuted}
          label={t("opsStrip.pref.cliTitle")}
          onChange={(checked) => setCliUpdatesMuted(!checked)}
        />
      </div>
    </div>
  );
}
