/** General Settings toggles for the floating quota orb and inline CLI update reminders. */
import { useSyncExternalStore, type ReactNode } from "react";
import { Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  opsPreferencesStore,
  setCliUpdatesMuted,
  setQuotaOrbHidden,
} from "./ops-preferences-store.ts";
import css from "./OpsPreferencesRow.module.css";

export function OpsPreferencesRow({
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport">): ReactNode {
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );

  return (
    <div className={css.group}>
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
