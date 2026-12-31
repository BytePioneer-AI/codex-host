/** Settings → General row for configuring voice transcription across 4 protocol modes. */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type TransitionEvent,
} from "react";
import {
  isValidVoiceBaseUrl,
  type VoiceConfigSnapshot,
  type VoiceProviderConfigSnapshot,
  type VoiceProviderMode,
} from "@codexhost/shared-contracts";
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { ApiError, voiceApi } from "./api.ts";
import {
  fetchVoiceConfigSwr,
  getCachedVoiceConfig,
  setCachedVoiceConfig,
} from "./voice-config-cache.ts";
import css from "./VoiceSettingsRow.module.css";
import { VoiceLocalModelPanel } from "./VoiceLocalModelPanel.tsx";

export type VoiceSettingsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport">;

type CustomVoiceProviderMode = Exclude<VoiceProviderMode, "codex" | "local">;

const DEFAULT_DEEPSEEK_HOST = "api.deepseek.com";

const MODE_OPTIONS = [
  { id: "codex", labelKey: "voiceSettings.mode.codex" },
  { id: "openai-compatible", labelKey: "voiceSettings.mode.openaiCompatible" },
  { id: "deepseek-asr", labelKey: "voiceSettings.mode.deepseekAsr" },
  { id: "openai-chat-audio", labelKey: "voiceSettings.mode.openaiChatAudio" },
  { id: "local", labelKey: "voiceSettings.mode.local" },
] as const satisfies readonly { id: VoiceProviderMode; labelKey: string }[];

function hostFromUrl(value: string): string | null {
  if (!isValidVoiceBaseUrl(value)) return null;
  try {
    return new URL(value.trim()).host;
  } catch {
    return null;
  }
}

function slotForMode(
  snapshot: VoiceConfigSnapshot | null,
  targetMode: CustomVoiceProviderMode,
): VoiceProviderConfigSnapshot {
  if (snapshot?.providers) return snapshot.providers[targetMode];
  if (snapshot && snapshot.mode === targetMode) {
    return {
      baseUrl: snapshot.baseUrl,
      model: snapshot.model,
      hasApiKey: snapshot.hasApiKey,
      ...(snapshot.apiKeyHint !== undefined ? { apiKeyHint: snapshot.apiKeyHint } : {}),
    };
  }
  return { baseUrl: "", model: "", hasApiKey: false };
}

export function VoiceSettingsRow({ t }: VoiceSettingsRowProps): ReactNode {
  const id = useId();
  const selectorRef = useRef<HTMLButtonElement>(null);
  const initialSnapshot = getCachedVoiceConfig();
  const initialMode: VoiceProviderMode = initialSnapshot?.mode ?? "codex";
  const initialSlot =
    initialMode === "codex" || initialMode === "local"
      ? null
      : slotForMode(initialSnapshot, initialMode);
  const [menuOpen, setMenuOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<VoiceConfigSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(initialSnapshot === null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<VoiceProviderMode>(initialMode);
  const [baseUrl, setBaseUrl] = useState(initialSlot?.baseUrl ?? "");
  const [model, setModel] = useState(initialSlot?.model ?? "");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "saved" | "error"; text: string } | null>(null);
  const userEditedRef = useRef(false);
  const hasSnapshotRef = useRef(initialSnapshot !== null);
  hasSnapshotRef.current = snapshot !== null;

  const loadDraftForMode = (
    nextSnapshot: VoiceConfigSnapshot | null,
    targetMode: VoiceProviderMode,
  ): void => {
    setMode(targetMode);
    setApiKeyInput("");
    setClearApiKey(false);
    if (targetMode === "codex" || targetMode === "local") {
      setBaseUrl("");
      setModel("");
      return;
    }
    const slot = slotForMode(nextSnapshot, targetMode);
    setBaseUrl(slot.baseUrl);
    setModel(slot.model);
  };

  useEffect(() => {
    let active = true;
    void fetchVoiceConfigSwr(() => voiceApi.getConfig()).then(
      (next) => {
        if (!active) return;
        setSnapshot(next);
        if (!userEditedRef.current) {
          loadDraftForMode(next, next.mode);
        }
        setLoadError(null);
        setLoading(false);
      },
      (error: unknown) => {
        if (!active) return;
        if (!hasSnapshotRef.current) {
          setLoadError(
            error instanceof ApiError && error.code === "voice/host-incompatible"
              ? t("voice.error.host-incompatible")
              : t("voiceSettings.loadFailed"),
          );
        }
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [t]);

  const applySavedSnapshot = (next: VoiceConfigSnapshot): void => {
    userEditedRef.current = false;
    setCachedVoiceConfig(next);
    setSnapshot(next);
    loadDraftForMode(next, next.mode);
  };

  const refreshSnapshot = (): void => {
    const run = (attempt: number): void => {
      void voiceApi.getConfig().then(
        (next) => {
          setCachedVoiceConfig(next);
          setSnapshot(next);
          // Model readiness can change while "Saved" is still showing; drop the
          // stale success feedback so the row reflects the refreshed status.
          setFeedback((current) => (current?.kind === "saved" ? null : current));
        },
        () => {
          if (attempt === 0) window.setTimeout(() => run(1), 1000);
        },
      );
    };
    run(0);
  };

  const handleModeSelect = (nextMode: VoiceProviderMode): void => {
    selectorRef.current?.focus({ preventScroll: true });
    setMenuOpen(false);
    if (saving || nextMode === mode) return;
    userEditedRef.current = true;
    setFeedback(null);
    if (nextMode === "codex" || nextMode === "local") {
      setSaving(true);
      void voiceApi
        .setConfig({ mode: nextMode })
        .then(
          (saved) => {
            applySavedSnapshot(saved);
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
      return;
    }
    loadDraftForMode(snapshot, nextMode);
  };

  const currentSlot = mode === "codex" || mode === "local" ? null : slotForMode(snapshot, mode);
  const hasSavedKey = currentSlot?.hasApiKey ?? false;

  const handleSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (saving || mode === "codex" || mode === "local") return;
    const trimmedUrl = baseUrl.trim();
    const trimmedModel = model.trim();
    const trimmedKey = apiKeyInput.trim();

    if (mode === "openai-compatible") {
      if (!isValidVoiceBaseUrl(trimmedUrl)) {
        setFeedback({ kind: "error", text: t("voiceSettings.invalidBaseUrl") });
        return;
      }
    } else if (mode === "deepseek-asr") {
      if (trimmedUrl.length > 0 && !isValidVoiceBaseUrl(trimmedUrl)) {
        setFeedback({ kind: "error", text: t("voiceSettings.invalidBaseUrl") });
        return;
      }
      const willHaveKey = trimmedKey.length > 0 || (hasSavedKey && !clearApiKey);
      if (!willHaveKey) {
        setFeedback({ kind: "error", text: t("voiceSettings.apiKeyRequired") });
        return;
      }
    } else if (mode === "openai-chat-audio") {
      if (!isValidVoiceBaseUrl(trimmedUrl)) {
        setFeedback({ kind: "error", text: t("voiceSettings.invalidBaseUrl") });
        return;
      }
      if (!trimmedModel) {
        setFeedback({ kind: "error", text: t("voiceSettings.modelRequired") });
        return;
      }
    }

    setSaving(true);
    setFeedback(null);
    const apiKeyParam = trimmedKey.length > 0 ? trimmedKey : clearApiKey ? null : undefined;
    void voiceApi
      .setConfig({
        mode,
        baseUrl: trimmedUrl,
        ...(mode === "deepseek-asr" ? {} : { model: trimmedModel }),
        ...(apiKeyParam !== undefined ? { apiKey: apiKeyParam } : {}),
      })
      .then(
        (saved) => {
          applySavedSnapshot(saved);
          setFeedback({ kind: "saved", text: t("voiceSettings.saved") });
        },
        (error: unknown) => {
          setFeedback({
            kind: "error",
            text:
              error instanceof ApiError && error.code === "voice/host-incompatible"
                ? t("voice.error.host-incompatible")
                : error instanceof ApiError && error.code === "voice/invalid-config"
                  ? mode === "deepseek-asr"
                    ? t("voiceSettings.apiKeyRequired")
                    : t("voiceSettings.invalidBaseUrl")
                  : t("voiceSettings.saveFailed"),
          });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  const selectedOption = MODE_OPTIONS.find((option) => option.id === mode) ?? MODE_OPTIONS[0];
  const savedSlot = mode === "codex" || mode === "local" ? null : slotForMode(snapshot, mode);
  const savedHost = savedSlot ? hostFromUrl(savedSlot.baseUrl) : null;

  let subtitle: string;
  if (loading && snapshot === null) {
    subtitle = "";
  } else if (loadError !== null) {
    subtitle = loadError;
  } else if (mode === "codex") {
    subtitle = snapshot?.codexAvailable
      ? t("voiceSettings.status.codexAvailable")
      : t("voiceSettings.status.codexUnavailable");
  } else if (mode === "local") {
    subtitle =
      snapshot?.mode === "local" && snapshot.available
        ? t("voiceSettings.status.localActive")
        : t("voiceSettings.status.localPending");
  } else if (mode === "openai-compatible") {
    subtitle =
      snapshot?.mode === "openai-compatible" && savedHost !== null
        ? t("voiceSettings.status.openaiCompatibleActive", { host: savedHost })
        : t("voiceSettings.status.openaiCompatiblePending");
  } else if (mode === "deepseek-asr") {
    subtitle =
      snapshot?.mode === "deepseek-asr" && savedSlot?.hasApiKey
        ? t("voiceSettings.status.deepseekAsrActive", {
            host: savedHost ?? DEFAULT_DEEPSEEK_HOST,
          })
        : t("voiceSettings.status.deepseekAsrPending");
  } else {
    subtitle =
      snapshot?.mode === "openai-chat-audio" && savedHost !== null && Boolean(savedSlot?.model)
        ? t("voiceSettings.status.openaiChatAudioActive", { host: savedHost })
        : t("voiceSettings.status.openaiChatAudioPending");
  }

  const apiKeyPlaceholder = clearApiKey
    ? t("voiceSettings.apiKeyClearingPlaceholder")
    : hasSavedKey
      ? currentSlot?.apiKeyHint
        ? t("voiceSettings.apiKeySavedHintPlaceholder", { hint: currentSlot.apiKeyHint })
        : t("voiceSettings.apiKeySavedPlaceholder")
      : t("voiceSettings.apiKeyPlaceholder");

  const panelOpen = mode !== "codex" && loadError === null;
  const panelWrapRef = useRef<HTMLDivElement>(null);
  const lastCustomModeRef = useRef<CustomVoiceProviderMode>("openai-compatible");
  if (mode !== "codex" && mode !== "local") {
    lastCustomModeRef.current = mode;
  }
  const [panelPhase, setPanelPhase] = useState<"closed" | "entering" | "open" | "closing">(() =>
    panelOpen ? "open" : "closed",
  );
  const prevPanelOpenRef = useRef(panelOpen);

  useLayoutEffect(() => {
    const wasOpen = prevPanelOpenRef.current;
    prevPanelOpenRef.current = panelOpen;
    if (panelOpen === wasOpen) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (panelOpen) {
      setPanelPhase(reduced ? "open" : "entering");
    } else {
      setPanelPhase(reduced ? "closed" : "closing");
    }
  }, [panelOpen]);

  useEffect(() => {
    if (panelPhase === "entering") {
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        panelWrapRef.current?.getBoundingClientRect();
        inner = requestAnimationFrame(() => {
          setPanelPhase("open");
        });
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    if (panelPhase === "closing") {
      const timer = window.setTimeout(() => {
        setPanelPhase("closed");
      }, 240);
      return () => {
        window.clearTimeout(timer);
      };
    }
    return undefined;
  }, [panelPhase]);

  const handlePanelTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      panelPhase === "closing" &&
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows"
    ) {
      setPanelPhase("closed");
    }
  };

  const renderedPanelMode: CustomVoiceProviderMode | "local" =
    mode === "local" ? "local" : mode !== "codex" ? mode : lastCustomModeRef.current;

  const panelShowsFeedback = panelPhase !== "closed" && renderedPanelMode !== "local";
  const rowFeedback = feedback !== null && !panelShowsFeedback ? feedback : null;
  const rowDescriptionError = rowFeedback?.kind === "error" || loadError !== null;

  const expanded =
    panelPhase !== "closed" ? (
      <div
        ref={panelWrapRef}
        className={css.panelWrap}
        data-phase={panelPhase}
        aria-hidden={panelPhase === "closing" || undefined}
        onTransitionEnd={handlePanelTransitionEnd}
      >
        <div className={css.panelInner}>
          {renderedPanelMode === "local" ? (
            <VoiceLocalModelPanel t={t} onReadyChange={refreshSnapshot} />
          ) : (
            <form
              className={css.panel}
              onSubmit={handleSave}
              data-voice-custom-panel={renderedPanelMode}
            >
              {renderedPanelMode === "deepseek-asr" && (
                <p className={css.modeNote}>{t("voiceSettings.note.deepseekAsr")}</p>
              )}
              {renderedPanelMode === "openai-chat-audio" && (
                <p className={css.modeNote}>{t("voiceSettings.note.openaiChatAudio")}</p>
              )}

              <div className={css.fields}>
                {renderedPanelMode !== "deepseek-asr" && (
                  <div className={css.field}>
                    <label htmlFor={`${id}-base-url`} className={css.label}>
                      {t("voiceSettings.baseUrlLabel")}
                    </label>
                    <input
                      id={`${id}-base-url`}
                      type="url"
                      className={settingsControlStyles.input}
                      value={baseUrl}
                      placeholder={
                        renderedPanelMode === "openai-chat-audio"
                          ? "https://ark.cn-beijing.volces.com/api/v3"
                          : "https://api.openai.com/v1"
                      }
                      autoComplete="off"
                      spellCheck={false}
                      disabled={saving || panelPhase === "closing"}
                      data-voice-base-url
                      onChange={(event) => {
                        userEditedRef.current = true;
                        setBaseUrl(event.currentTarget.value);
                        setFeedback(null);
                      }}
                    />
                  </div>
                )}

                {renderedPanelMode !== "deepseek-asr" && (
                  <div className={css.field}>
                    <label htmlFor={`${id}-model`} className={css.label}>
                      {t(
                        renderedPanelMode === "openai-chat-audio"
                          ? "voiceSettings.modelRequiredLabel"
                          : "voiceSettings.modelLabel",
                      )}
                    </label>
                    <input
                      id={`${id}-model`}
                      type="text"
                      className={settingsControlStyles.input}
                      value={model}
                      placeholder={
                        renderedPanelMode === "openai-chat-audio"
                          ? "doubao-seed-2-0-lite-260215 / qwen3-asr-flash"
                          : "whisper-1"
                      }
                      autoComplete="off"
                      spellCheck={false}
                      disabled={saving || panelPhase === "closing"}
                      data-voice-model
                      onChange={(event) => {
                        userEditedRef.current = true;
                        setModel(event.currentTarget.value);
                        setFeedback(null);
                      }}
                    />
                  </div>
                )}

                <div className={css.field}>
                  <label htmlFor={`${id}-api-key`} className={css.label}>
                    {t(
                      renderedPanelMode === "deepseek-asr"
                        ? "voiceSettings.apiKeyRequiredLabel"
                        : "voiceSettings.apiKeyLabel",
                    )}
                  </label>
                  <div className={css.keyRow}>
                    <input
                      id={`${id}-api-key`}
                      type="password"
                      className={settingsControlStyles.input}
                      value={apiKeyInput}
                      placeholder={apiKeyPlaceholder}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={saving || panelPhase === "closing"}
                      data-voice-api-key
                      onChange={(event) => {
                        userEditedRef.current = true;
                        setApiKeyInput(event.currentTarget.value);
                        if (clearApiKey) setClearApiKey(false);
                        setFeedback(null);
                      }}
                    />
                    {hasSavedKey && apiKeyInput.length === 0 && (
                      <button
                        type="button"
                        className={settingsControlStyles.button}
                        disabled={saving || panelPhase === "closing"}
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

                {renderedPanelMode === "deepseek-asr" && (
                  <div className={css.field}>
                    <label htmlFor={`${id}-base-url`} className={css.label}>
                      {t("voiceSettings.customBaseUrlOptionalLabel")}
                    </label>
                    <input
                      id={`${id}-base-url`}
                      type="url"
                      className={settingsControlStyles.input}
                      value={baseUrl}
                      placeholder="https://api.deepseek.com/v1/tools/asr"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={saving || panelPhase === "closing"}
                      data-voice-base-url
                      onChange={(event) => {
                        userEditedRef.current = true;
                        setBaseUrl(event.currentTarget.value);
                        setFeedback(null);
                      }}
                    />
                  </div>
                )}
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
                <Button
                  type="submit"
                  variant="tinted"
                  className={settingsControlStyles.tintedAction}
                  disabled={saving || panelPhase === "closing"}
                  data-voice-save
                >
                  {t(saving ? "voiceSettings.saving" : "voiceSettings.save")}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    ) : undefined;

  return (
    <SettingsRow
      title={t("voiceSettings.title")}
      titleId={`${id}-title`}
      description={rowFeedback?.text ?? subtitle}
      descriptionTone={rowDescriptionError ? "error" : "default"}
      descriptionRole={rowDescriptionError ? "alert" : undefined}
      data-voice-settings
      controlClassName={css.controlSlot}
      control={
        <Menu
          open={menuOpen}
          onClose={() => {
            setMenuOpen(false);
          }}
          items={MODE_OPTIONS.map((option) => ({
            id: option.id,
            label: t(option.labelKey),
          }))}
          selectedId={mode}
          onSelect={(selectedId) => {
            handleModeSelect(selectedId as VoiceProviderMode);
          }}
          align="end"
          portal
          anchor={
            <button
              ref={selectorRef}
              type="button"
              className={settingsControlStyles.trigger}
              disabled={saving || loadError !== null}
              aria-labelledby={`${id}-title ${id}-mode-value`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-voice-mode-select
              onClick={() => {
                setMenuOpen((open) => !open);
              }}
            >
              <span id={`${id}-mode-value`} className={settingsControlStyles.triggerLabel}>
                {t(selectedOption.labelKey)}
              </span>
              <IconChevronDownOutlineRegular
                size={14}
                className={
                  menuOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
                }
              />
            </button>
          }
        />
      }
      expanded={expanded}
      expandedFlush
    />
  );
}
