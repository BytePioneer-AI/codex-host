/** Settings → General toggle for hiding the composer voice input button. */
import { useEffect, useState, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { ApiError, voiceApi } from "./api.ts";
import {
  fetchVoiceConfigSwr,
  getCachedVoiceConfig,
  setCachedVoiceConfig,
} from "./voice-config-cache.ts";

export type VoiceInputButtonRowProps = PropsLocale<"codexhostImport">;

export function VoiceInputButtonRow({ t }: VoiceInputButtonRowProps): ReactNode {
  const [hidden, setHidden] = useState(getCachedVoiceConfig()?.hideInputButton === true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetchVoiceConfigSwr(() => voiceApi.getConfig()).then(
      (snapshot) => {
        if (!active) return;
        setHidden(snapshot.hideInputButton === true);
        setLoadError(null);
      },
      (cause: unknown) => {
        if (!active) return;
        setLoadError(
          cause instanceof ApiError && cause.code === "voice/host-incompatible"
            ? t("voice.error.host-incompatible")
            : t("voiceSettings.loadFailed"),
        );
      },
    );
    return () => {
      active = false;
    };
  }, [t]);

  const description = loadError ?? saveError ?? t("voiceSettings.hideButton.description");
  const descriptionError = loadError ?? saveError;

  return (
    <SettingsRow
      title={t("voiceSettings.hideButton.title")}
      description={description}
      descriptionTone={descriptionError !== null ? "error" : "default"}
      descriptionRole={descriptionError !== null ? "alert" : undefined}
      data-voice-hide-button-settings
      control={
        <Switch
          label={t("voiceSettings.hideButton.title")}
          checked={hidden}
          disabled={busy || loadError !== null}
          onChange={(next) => {
            setBusy(true);
            setSaveError(null);
            void voiceApi
              .setInputButtonHidden(next)
              .then((snapshot) => {
                setCachedVoiceConfig(snapshot);
                setHidden(snapshot.hideInputButton === true);
              })
              .catch(() => {
                setSaveError(t("voiceSettings.saveFailed"));
              })
              .finally(() => setBusy(false));
          }}
        />
      }
    />
  );
}
