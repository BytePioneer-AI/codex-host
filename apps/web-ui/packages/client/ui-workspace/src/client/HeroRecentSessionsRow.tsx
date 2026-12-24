import { useState } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { HeroRecentPreferences } from "./workspace-preferences.ts";

type HeroRecentSessionsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"workspace"> &
  InjectFace<{
    hooks: { preference: HostObservable<ConfigFormSnapshot<HeroRecentPreferences>> };
    setEnabled: (enabled: boolean) => Promise<boolean>;
  }>;

export function HeroRecentSessionsRow({
  usePreference,
  setEnabled,
  t,
}: HeroRecentSessionsRowProps) {
  const enabled = usePreference((snapshot) => snapshot.value?.showHeroRecentSessions ?? true);
  const [failed, setFailed] = useState(false);
  const title = t("heroRecent.settings.title");
  return (
    <SettingsRow
      title={title}
      description={failed ? t("recent.settings.error") : undefined}
      descriptionTone={failed ? "error" : "default"}
      descriptionRole={failed ? "alert" : undefined}
      control={
        <Switch
          checked={enabled}
          label={title}
          onChange={(next) => {
            void setEnabled(next).then(
              (saved) => setFailed(!saved),
              () => setFailed(true),
            );
          }}
        />
      }
    />
  );
}
