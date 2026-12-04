/** Settings → General row for configuring voice transcription (Codex default or custom OpenAI-compatible). */
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import {
  isValidVoiceBaseUrl,
  type VoiceConfigSnapshot,
  type VoiceProviderMode,
} from "@codexhost/shared-contracts";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { ApiError, voiceApi } from "./api.ts";
import css from "./VoiceSettingsRow.module.css";

export type VoiceSettingsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport">;

const VOICE_PRESETS = [
  {
    id: "siliconflow",
    labelKey: "voiceSettings.preset.siliconflow" as const,
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "FunAudioLLM/SenseVoiceSmall",
  },
  {
    id: "groq",
    labelKey: "voiceSettings.preset.groq" as const,
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
  },
  {
    id: "openai",
    labelKey: "voiceSettings.preset.openai" as const,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini-transcribe",
  },
  {
    id: "local",
    labelKey: "voiceSettings.preset.local" as const,
    baseUrl: "http://127.0.0.1:8000/v1",
    model: "whisper-1",
  },
] as const;

function hostFromUrl(value: string): string | null {
  if (!isValidVoiceBaseUrl(value)) return null;
  try {
    return new URL(value.trim()).host;
  } catch {
    return null;
  }
}

function normalizeForMatch(value: string): string {
  return value.trim().replace(/\/+$/u, "").toLowerCase();
}

export function VoiceSettingsRow({ t }: VoiceSettingsRowProps): ReactNode {
  const id = useId();
  const [snapshot, setSnapshot] = useState<VoiceConfigSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<VoiceProviderMode>("codex");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "saved" | "error"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void voiceApi.getConfig().then(
      (next) => {
        if (!active) return;
        setSnapshot(next);
        setMode(next.mode);
        setBaseUrl(next.baseUrl);
        setModel(next.model);
        setApiKeyInput("");
        setClearApiKey(false);
        setLoadError(null);
        setLoading(false);
      },
      (error: unknown) => {
        if (!active) return;
        setLoadError(
          error instanceof ApiError && error.code === "voice/host-incompatible"
            ? t("voice.error.host-incompatible")
            : t("voiceSettings.loadFailed"),
        );
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [t]);

  const applySnapshot = (next: VoiceConfigSnapshot): void => {
    setSnapshot(next);
    setMode(next.mode);
    setBaseUrl(next.baseUrl);
    setModel(next.model);
    setApiKeyInput("");
    setClearApiKey(false);
  };

  const handleModeChange = (nextMode: VoiceProviderMode): void => {
    if (saving || nextMode === mode) return;
    setFeedback(null);
    setMode(nextMode);
    if (nextMode === "codex") {
      setSaving(true);
      void voiceApi
        .setConfig({ mode: "codex" })
        .then(
          (saved) => {
            applySnapshot(saved);
            setFeedback({ kind: "saved", text: t("voiceSettings.saved") });
          },
          (error: unknown) => {
            setFeedback({
              kind: "error",
              text:
                error instanceof ApiError && error.code === "voice/host-incompatible"
                  ? t("voice.error.host-incompatible")
                  : t("voiceSettings.saveFailed"),
            });
          },
        )
        .finally(() => {
          setSaving(false);
        });
    }
  };

  const handlePresetClick = (preset: (typeof VOICE_PRESETS)[number]): void => {
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    setFeedback(null);
  };

  const handleSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (saving) return;
    const trimmedUrl = baseUrl.trim();
    if (!isValidVoiceBaseUrl(trimmedUrl)) {
      setFeedback({ kind: "error", text: t("voiceSettings.invalidBaseUrl") });
      return;
    }
    setSaving(true);
    setFeedback(null);
    const trimmedKey = apiKeyInput.trim();
    const apiKeyParam = trimmedKey.length > 0 ? trimmedKey : clearApiKey ? null : undefined;
    void voiceApi
      .setConfig({
        mode: "openai-compatible",
        baseUrl: trimmedUrl,
        model: model.trim(),
        ...(apiKeyParam !== undefined ? { apiKey: apiKeyParam } : {}),
      })
      .then(
        (saved) => {
          applySnapshot(saved);
          setFeedback({ kind: "saved", text: t("voiceSettings.saved") });
        },
        (error: unknown) => {
          setFeedback({
            kind: "error",
            text:
              error instanceof ApiError && error.code === "voice/host-incompatible"
                ? t("voice.error.host-incompatible")
                : error instanceof ApiError && error.code === "voice/invalid-config"
                  ? t("voiceSettings.invalidBaseUrl")
                  : t("voiceSettings.saveFailed"),
          });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  const activeHost = snapshot ? hostFromUrl(snapshot.baseUrl) : null;
  const subtitle = loading
    ? t("voiceSettings.loading")
    : loadError !== null
      ? loadError
      : mode === "codex"
        ? snapshot?.codexAvailable
          ? t("voiceSettings.status.codexAvailable")
          : t("voiceSettings.status.codexUnavailable")
        : snapshot?.mode === "openai-compatible" && activeHost !== null
          ? t("voiceSettings.status.customActive", { host: activeHost })
          : t("voiceSettings.status.customPending");

  const hasSavedKey = snapshot?.hasApiKey ?? false;
  const apiKeyPlaceholder = clearApiKey
    ? t("voiceSettings.apiKeyClearingPlaceholder")
    : hasSavedKey
      ? snapshot?.apiKeyHint
        ? t("voiceSettings.apiKeySavedHintPlaceholder", { hint: snapshot.apiKeyHint })
        : t("voiceSettings.apiKeySavedPlaceholder")
      : t("voiceSettings.apiKeyPlaceholder");

  const normalizedUrl = normalizeForMatch(baseUrl);

  return (
    <div className={css.section} data-voice-settings>
      <div className={css.row}>
        <div className={css.rowText}>
          <div className={css.title} id={`${id}-title`}>
            {t("voiceSettings.title")}
          </div>
          <div
            className={loadError !== null ? css.descError : css.desc}
            role={loadError !== null ? "alert" : undefined}
          >
            {subtitle}
          </div>
        </div>
        <div
          className={css.segmented}
          role="radiogroup"
          aria-labelledby={`${id}-title`}
          data-voice-mode-switch
        >
          <button
            type="button"
            role="radio"
            aria-checked={mode === "codex"}
            className={css.segment}
            disabled={loading || saving || loadError !== null}
            data-voice-mode="codex"
            onClick={() => {
              handleModeChange("codex");
            }}
          >
            {t("voiceSettings.mode.codex")}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === "openai-compatible"}
            className={css.segment}
            disabled={loading || saving || loadError !== null}
            data-voice-mode="openai-compatible"
            onClick={() => {
              handleModeChange("openai-compatible");
            }}
          >
            {t("voiceSettings.mode.openaiCompatible")}
          </button>
        </div>
      </div>

      {mode === "openai-compatible" && loadError === null && (
        <form className={css.panel} onSubmit={handleSave} data-voice-custom-panel>
          <div className={css.presetsBlock}>
            <span className={css.presetsLabel}>{t("voiceSettings.presets")}</span>
            <div className={css.presetRow}>
              {VOICE_PRESETS.map((preset) => {
                const active =
                  normalizedUrl.length > 0 && normalizedUrl === normalizeForMatch(preset.baseUrl);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={css.presetPill}
                    data-active={active ? "true" : undefined}
                    data-voice-preset={preset.id}
                    disabled={saving}
                    onClick={() => {
                      handlePresetClick(preset);
                    }}
                  >
                    {t(preset.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className={css.fields}>
            <div className={css.field}>
              <label htmlFor={`${id}-base-url`} className={css.label}>
                {t("voiceSettings.baseUrlLabel")}
              </label>
              <input
                id={`${id}-base-url`}
                type="url"
                className={css.input}
                value={baseUrl}
                placeholder="https://api.siliconflow.cn/v1"
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                data-voice-base-url
                onChange={(event) => {
                  setBaseUrl(event.currentTarget.value);
                  setFeedback(null);
                }}
              />
            </div>

            <div className={css.field}>
              <label htmlFor={`${id}-model`} className={css.label}>
                {t("voiceSettings.modelLabel")}
              </label>
              <input
                id={`${id}-model`}
                type="text"
                className={css.input}
                value={model}
                placeholder="FunAudioLLM/SenseVoiceSmall"
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                data-voice-model
                onChange={(event) => {
                  setModel(event.currentTarget.value);
                  setFeedback(null);
                }}
              />
            </div>

            <div className={css.field}>
              <label htmlFor={`${id}-api-key`} className={css.label}>
                {t("voiceSettings.apiKeyLabel")}
              </label>
              <div className={css.keyRow}>
                <input
                  id={`${id}-api-key`}
                  type="password"
                  className={css.input}
                  value={apiKeyInput}
                  placeholder={apiKeyPlaceholder}
                  autoComplete="new-password"
                  spellCheck={false}
                  disabled={saving}
                  data-voice-api-key
                  onChange={(event) => {
                    setApiKeyInput(event.currentTarget.value);
                    if (clearApiKey) setClearApiKey(false);
                    setFeedback(null);
                  }}
                />
                {hasSavedKey && apiKeyInput.length === 0 && (
                  <button
                    type="button"
                    className={css.clearKeyButton}
                    disabled={saving}
                    data-voice-clear-key
                    onClick={() => {
                      setClearApiKey((current) => !current);
                      setFeedback(null);
                    }}
                  >
                    {t(clearApiKey ? "voiceSettings.undoClearKey" : "voiceSettings.clearKey")}
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className={css.footer}>
            <div
              className={
                feedback?.kind === "error"
                  ? `${css.feedback} ${css.feedbackError}`
                  : feedback?.kind === "saved"
                    ? `${css.feedback} ${css.feedbackSaved}`
                    : css.feedback
              }
              role={
                feedback?.kind === "error"
                  ? "alert"
                  : feedback?.kind === "saved"
                    ? "status"
                    : undefined
              }
              data-voice-feedback={feedback?.kind}
            >
              {feedback?.text ?? ""}
            </div>
            <button type="submit" className={css.saveButton} disabled={saving} data-voice-save>
              {t(saving ? "voiceSettings.saving" : "voiceSettings.save")}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
