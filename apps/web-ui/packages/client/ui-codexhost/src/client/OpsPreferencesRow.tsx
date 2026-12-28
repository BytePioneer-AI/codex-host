/** General Settings toggles for the floating quota orb and inline CLI update reminders. */
import { useSyncExternalStore, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import css from "./OpsPreferencesRow.module.css";
import {
  opsPreferencesStore,
  setCliUpdatesMuted,
  setQuotaOrbAutoHide,
  setQuotaOrbHidden,
} from "./ops-preferences-store.ts";

export function OpsPreferencesRow({
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport">): ReactNode {
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );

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
      <div
        className={css.autoHide}
        inert={prefs.quotaOrbHidden || undefined}
        aria-hidden={prefs.quotaOrbHidden || undefined}
      >
        <div className={css.inner}>
          <SettingsRow
            className={css.divider}
            title={t("opsStrip.pref.orbAutoHideTitle")}
            description={t("opsStrip.pref.orbAutoHideDescription")}
            control={
              <Switch
                checked={prefs.quotaOrbAutoHide}
                label={t("opsStrip.pref.orbAutoHideTitle")}
                onChange={setQuotaOrbAutoHide}
              />
            }
          />
        </div>
      </div>
      <SettingsRow
        className={css.divider}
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
