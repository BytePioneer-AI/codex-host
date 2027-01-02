/** Settings row that turns notifications on or off for this browser or native shell. */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  SegmentedControl,
  SelectField,
  Switch,
  SettingsRow,
  settingsControlStyles,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  childSessionMute,
  disableNotifications,
  enableNotifications,
  notificationBadgeMode,
  notificationLiveActivityConfig,
  notificationSoundConfig,
  notificationState,
  pickNotificationSoundFile,
  previewNotificationSound,
  sendTestNotification,
  setNotificationLiveActivityEnabled,
  setNotificationMode,
  setNotificationSound,
  type NotificationState,
  type ShellLiveActivityConfig,
} from "./notifications.ts";
import { refreshShellBadge, refreshShellBadgeSettings } from "./shell-badge.ts";
import { refreshShellLiveActivitySettings } from "./shell-live-activity.ts";
import {
  getAndroidNotificationPort,
  getMobileNotificationsBridge,
  getShellNotificationBridge,
  LEGACY_NOTIFICATION_SOUNDS,
  type ShellNotificationMode,
  type ShellNotificationSoundConfig,
  type ShellNotificationSoundPreset,
} from "./shell-notifications.ts";
import css from "./NotificationsRow.module.css";

export type NotificationsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport">;

/** How long a badge-mode test stays on the application icon before the real count returns. */
const BADGE_PREVIEW_MS = 3000;

function soundFileBasename(filePath: string): string {
  const parts = filePath.split(/[/\\]/u);
  return parts[parts.length - 1] || filePath;
}

function isMediaSoundPreset(
  sound: ShellNotificationSoundPreset,
  config: ShellNotificationSoundConfig,
): boolean {
  return (
    sound !== "system" &&
    sound !== "none" &&
    !config.builtinSounds?.some((item) => item.sound === sound && !item.available)
  );
}

/**
 * Render the notification toggle with its current browser or native-shell state.
 * Native shells that can badge their icon also offer the reminder style below the toggle,
 * and shells with audio support offer notification sound and volume rows.
 * @param props - slot props with the locale seat.
 * @returns the row.
 */
export function NotificationsRow(props: NotificationsRowProps): ReactNode {
  const mobile = getMobileNotificationsBridge();
  const android = getAndroidNotificationPort();
  if (!mobile && !android) return <StandardNotificationsRow {...props} />;
  return (
    <SettingsRow
      title={props.t("notifications.title")}
      description={props.t("notifications.android.description")}
      control={
        <button
          type="button"
          className={settingsControlStyles.button}
          onClick={() => {
            if (mobile) mobile.openSettings();
            else android?.postMessage("settings");
          }}
        >
          {props.t("notifications.android.manage")}
        </button>
      }
    />
  );
}

function StandardNotificationsRow({ t }: NotificationsRowProps): ReactNode {
  const [state, setState] = useState<NotificationState | null>(null);
  const [muted, setMuted] = useState<boolean>();
  const [mode, setMode] = useState<ShellNotificationMode | undefined>(undefined);
  const [soundConfig, setSoundConfig] = useState<ShellNotificationSoundConfig | undefined>(
    undefined,
  );
  const [liveActivityConfig, setLiveActivityConfig] = useState<ShellLiveActivityConfig | undefined>(
    undefined,
  );
  const [liveActivityBusy, setLiveActivityBusy] = useState(false);
  const [liveActivityError, setLiveActivityError] = useState<string | null>(null);
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);
  const [soundBusy, setSoundBusy] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [soundError, setSoundError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testSent, setTestSent] = useState<"banner" | "badge" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const volumeDirtyRef = useRef(false);
  const styleControlId = useId();
  const soundSelectId = useId();
  const volumeSliderId = useId();
  const bridge = getShellNotificationBridge();
  const shellMode = bridge !== undefined;
  const openSystemSettings = bridge?.openSystemSettings;
  const badge = mode === "badge" || mode === "both";
  const bannerActive = mode !== "badge";

  useEffect(() => {
    const refresh = () => {
      void notificationState().then(setState, () => {
        setState("unsupported");
      });
      if (!shellMode) return;
      void notificationBadgeMode().then(setMode, () => setMode(undefined));
      void notificationSoundConfig().then(setSoundConfig, () => setSoundConfig(undefined));
      void notificationLiveActivityConfig().then(setLiveActivityConfig, () =>
        setLiveActivityConfig(undefined),
      );
    };
    refresh();
    if (!shellMode) return;
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
    };
  }, [shellMode]);

  useEffect(() => {
    if (shellMode || state !== "on") {
      setMuted(undefined);
      return;
    }
    let current = true;
    void childSessionMute().then(
      (value) => {
        if (current) setMuted(value);
      },
      (reason: unknown) => {
        if (current) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      current = false;
    };
  }, [shellMode, state]);

  const builtinSounds = soundConfig?.builtinSounds;
  const soundOptions = useMemo<readonly SelectFieldOption<ShellNotificationSoundPreset>[]>(() => {
    const presets: readonly ShellNotificationSoundPreset[] = builtinSounds
      ? [
          "default",
          "none",
          ...builtinSounds.filter(({ sound }) => sound !== "default").map(({ sound }) => sound),
          "custom",
        ]
      : LEGACY_NOTIFICATION_SOUNDS;
    return presets.map((preset) => {
      const disabled =
        preset !== "default" &&
        builtinSounds?.some((item) => item.sound === preset && !item.available);
      return {
        value: preset,
        label: t(`notifications.sound.preset.${preset}`),
        ...(disabled ? { disabled, description: t("notifications.sound.unavailable") } : {}),
      };
    });
  }, [t, builtinSounds]);

  const applySoundConfig = (applied: ShellNotificationSoundConfig): void => {
    setSoundConfig((current) => ({ ...current, ...applied }));
  };

  const run = <T,>(action: () => Promise<T>, onDone: (next: T) => void): void => {
    setBusy(true);
    setError(null);
    setTestSent(null);
    action().then(
      (next) => {
        onDone(next);
        setBusy(false);
      },
      (reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason));
        setBusy(false);
      },
    );
  };

  const playPreview = (override?: {
    readonly sound?: ShellNotificationSoundPreset;
    readonly soundVolume?: number;
    readonly customSoundPath?: string | null;
  }): void => {
    setPreviewing(true);
    setSoundError(null);
    void previewNotificationSound(override)
      .then((played) => {
        if (!played) setSoundError(t("notifications.sound.previewFailed"));
      })
      .catch((reason: unknown) => {
        console.warn("[notifications] preview sound failed", reason);
        setSoundError(t("notifications.sound.previewFailed"));
      })
      .finally(() => setPreviewing(false));
  };

  const chooseCustomSound = (): void => {
    if (soundConfig === undefined) return;
    setSoundBusy(true);
    setSoundError(null);
    void pickNotificationSoundFile()
      .then(async (picked) => {
        if (picked === null) return;
        const applied = await setNotificationSound({ sound: "custom", customSoundPath: picked });
        applySoundConfig(applied);
        if (applied.soundVolume > 0) {
          playPreview({
            sound: applied.sound,
            soundVolume: applied.soundVolume,
            customSoundPath: applied.customSoundPath,
          });
        }
      })
      .catch((reason: unknown) => {
        console.warn("[notifications] choose custom sound failed", reason);
        setSoundError(t("notifications.sound.saveFailed"));
      })
      .finally(() => setSoundBusy(false));
  };

  const handleSoundPresetChange = (next: ShellNotificationSoundPreset): void => {
    if (soundConfig === undefined) return;
    if (next === "custom" && soundConfig.customSoundPath === null) {
      chooseCustomSound();
      return;
    }
    setSoundBusy(true);
    setSoundError(null);
    void setNotificationSound({ sound: next })
      .then((applied) => {
        applySoundConfig(applied);
        if (isMediaSoundPreset(applied.sound, soundConfig) && applied.soundVolume > 0) {
          if (applied.sound !== "custom" || applied.customSoundPath !== null) {
            playPreview({
              sound: applied.sound,
              soundVolume: applied.soundVolume,
              customSoundPath: applied.customSoundPath,
            });
          }
        }
      })
      .catch((reason: unknown) => {
        console.warn("[notifications] update sound preset failed", reason);
        setSoundError(t("notifications.sound.saveFailed"));
      })
      .finally(() => setSoundBusy(false));
  };

  const commitVolume = (nextVolume: number): void => {
    if (!volumeDirtyRef.current || soundConfig === undefined) return;
    volumeDirtyRef.current = false;
    setSoundBusy(true);
    setSoundError(null);
    void setNotificationSound({ soundVolume: nextVolume })
      .then((applied) => {
        applySoundConfig(applied);
        setVolumeDraft(null);
        if (
          isMediaSoundPreset(applied.sound, soundConfig) &&
          applied.soundVolume > 0 &&
          (applied.sound !== "custom" || applied.customSoundPath !== null)
        ) {
          playPreview({
            sound: applied.sound,
            soundVolume: applied.soundVolume,
            customSoundPath: applied.customSoundPath,
          });
        }
      })
      .catch((reason: unknown) => {
        console.warn("[notifications] update sound volume failed", reason);
        setVolumeDraft(null);
        setSoundError(t("notifications.sound.saveFailed"));
      })
      .finally(() => setSoundBusy(false));
  };

  const descriptionKey =
    state === null
      ? null
      : shellMode && state === "denied"
        ? "notifications.shell.denied"
        : shellMode && state === "unsupported"
          ? "notifications.shell.unsupported"
          : state === "on" && mode === "badge"
            ? "notifications.badge.on"
            : (`notifications.${state}` as const);
  const description =
    error ??
    (testSent === "badge"
      ? t("notifications.badge.testSent")
      : testSent === "banner"
        ? t("notifications.testSent")
        : descriptionKey === null
          ? ""
          : t(descriptionKey));

  const test = (): void => {
    setTesting(true);
    setError(null);
    setTestSent(null);
    void sendTestNotification({
      title: t("notifications.testTitle"),
      body: t("notifications.testBody"),
    })
      .then((sent) => {
        if (!sent) {
          setError(t("notifications.testNotSent"));
          return;
        }
        setTestSent(badge ? "badge" : "banner");
        if (badge) window.setTimeout(() => void refreshShellBadge(), BADGE_PREVIEW_MS);
      })
      .catch(() => setError(t("notifications.testFailed")))
      .finally(() => setTesting(false));
  };

  const openSettings = (): void => {
    if (openSystemSettings === undefined) return;
    setError(null);
    void openSystemSettings().catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };

  const control =
    state === "denied" && openSystemSettings !== undefined ? (
      <div className={css.actions}>
        <button
          type="button"
          className={settingsControlStyles.button}
          disabled={busy || testing}
          onClick={() => {
            openSettings();
          }}
        >
          {t("notifications.openSettings")}
        </button>
      </div>
    ) : state === "off" || state === "on" ? (
      <div className={css.actions}>
        {state === "on" && (
          <button
            type="button"
            className={settingsControlStyles.button}
            disabled={busy || testing}
            aria-busy={testing}
            onClick={() => {
              test();
            }}
          >
            {t(testing ? "notifications.testing" : "notifications.test")}
          </button>
        )}
        <button
          type="button"
          className={settingsControlStyles.button}
          disabled={busy || testing}
          onClick={() => {
            run(state === "on" ? disableNotifications : enableNotifications, (next) => {
              setState(next);
              refreshShellBadgeSettings();
            });
          }}
        >
          {state === "on" ? t("notifications.disable") : t("notifications.enable")}
        </button>
      </div>
    ) : undefined;

  const showSoundRows = shellMode && state === "on" && bannerActive && soundConfig !== undefined;
  const mediaSoundSelected =
    soundConfig !== undefined && isMediaSoundPreset(soundConfig.sound, soundConfig);
  const canAdjustVolume =
    soundConfig !== undefined && (mediaSoundSelected || soundConfig.sound === "default");
  const canPreviewSound =
    mediaSoundSelected && (soundConfig.sound !== "custom" || soundConfig.customSoundPath !== null);
  const effectiveVolume = volumeDraft ?? soundConfig?.soundVolume ?? 70;

  const soundDescription: ReactNode =
    soundError !== null ? (
      soundError
    ) : soundConfig === undefined ? (
      ""
    ) : soundConfig.sound === "system" || (!mediaSoundSelected && soundConfig.sound !== "none") ? (
      t("notifications.sound.systemDescription")
    ) : soundConfig.sound === "none" ? (
      t("notifications.sound.noneDescription")
    ) : soundConfig.sound === "custom" ? (
      soundConfig.customSoundPath !== null ? (
        <span className={css.customPath} title={soundConfig.customSoundPath}>
          {soundFileBasename(soundConfig.customSoundPath)}
        </span>
      ) : (
        t("notifications.sound.customEmpty")
      )
    ) : (
      t("notifications.sound.mediaDescription")
    );

  return (
    <>
      <SettingsRow
        title={t("notifications.title")}
        description={description}
        descriptionTone={error !== null ? "error" : "default"}
        descriptionRole={error !== null ? "alert" : testSent !== null ? "status" : undefined}
        control={control}
        controlClassName={css.controlSlot}
      >
        {shellMode && state === "on" && mode !== undefined && (
          <SegmentedControl<ShellNotificationMode>
            id={styleControlId}
            className={css.styleControl}
            label={t("notifications.badge.style")}
            value={mode}
            disabled={busy || testing}
            options={[
              { value: "banner", label: t("notifications.badge.mode.banner") },
              { value: "badge", label: t("notifications.badge.mode.badge") },
              { value: "both", label: t("notifications.badge.mode.both") },
            ]}
            onChange={(next) => {
              run(
                () => setNotificationMode(next),
                (applied) => {
                  setMode(applied);
                  refreshShellBadgeSettings();
                },
              );
            }}
          />
        )}
      </SettingsRow>
      {showSoundRows && (
        <SettingsRow
          title={t("notifications.sound.title")}
          description={soundDescription}
          descriptionTone={soundError !== null ? "error" : "default"}
          descriptionRole={soundError !== null ? "alert" : undefined}
          controlClassName={css.soundControlSlot}
          control={
            <div className={css.soundControls}>
              <SelectField<ShellNotificationSoundPreset>
                id={soundSelectId}
                className={css.soundSelect}
                menuClassName={css.soundMenu}
                align="end"
                ariaLabel={t("notifications.sound.title")}
                value={soundConfig.sound}
                options={soundOptions}
                disabled={busy || testing || soundBusy}
                onChange={handleSoundPresetChange}
              />
              {soundConfig.sound === "custom" && bridge?.pickSoundFile !== undefined && (
                <button
                  type="button"
                  className={settingsControlStyles.button}
                  disabled={busy || testing || soundBusy}
                  onClick={chooseCustomSound}
                >
                  {t(
                    soundConfig.customSoundPath !== null
                      ? "notifications.sound.changeFile"
                      : "notifications.sound.chooseFile",
                  )}
                </button>
              )}
              {canPreviewSound && (
                <button
                  type="button"
                  className={settingsControlStyles.button}
                  disabled={busy || testing || soundBusy || previewing || effectiveVolume <= 0}
                  aria-busy={previewing}
                  onClick={() => {
                    playPreview({
                      sound: soundConfig.sound,
                      soundVolume: effectiveVolume,
                      customSoundPath: soundConfig.customSoundPath,
                    });
                  }}
                >
                  {t("notifications.sound.preview")}
                </button>
              )}
            </div>
          }
        />
      )}
      {showSoundRows && canAdjustVolume && (
        <SettingsRow
          title={
            <label htmlFor={volumeSliderId} className={css.volumeLabel}>
              {t("notifications.sound.volume")}
            </label>
          }
          controlClassName={css.volumeControl}
          control={
            <div className={css.sliderWrap}>
              <input
                id={volumeSliderId}
                type="range"
                min={0}
                max={100}
                step={1}
                value={effectiveVolume}
                aria-valuetext={`${effectiveVolume}%`}
                disabled={busy || testing || soundBusy}
                className={css.slider}
                style={{ "--ch-slider-progress": `${effectiveVolume}%` } as CSSProperties}
                onChange={(event) => {
                  volumeDirtyRef.current = true;
                  setVolumeDraft(Number(event.currentTarget.value));
                }}
                onPointerUp={(event) => {
                  commitVolume(Number(event.currentTarget.value));
                }}
                onPointerCancel={(event) => {
                  commitVolume(Number(event.currentTarget.value));
                }}
                onKeyUp={(event) => {
                  commitVolume(Number(event.currentTarget.value));
                }}
                onBlur={(event) => {
                  commitVolume(Number(event.currentTarget.value));
                }}
              />
              <span className={css.volumeValue}>{effectiveVolume}%</span>
            </div>
          }
        />
      )}
      {shellMode && liveActivityConfig?.supported === true && (
        <SettingsRow
          title={t("notifications.liveActivity.title")}
          description={
            liveActivityError ??
            t(
              liveActivityConfig.systemEnabled
                ? "notifications.liveActivity.description"
                : "notifications.liveActivity.systemDisabled",
            )
          }
          descriptionTone={liveActivityError !== null ? "error" : "default"}
          descriptionRole={liveActivityError !== null ? "alert" : undefined}
          control={
            <div className={css.actions}>
              {!liveActivityConfig.systemEnabled && openSystemSettings !== undefined && (
                <button
                  type="button"
                  className={settingsControlStyles.button}
                  disabled={liveActivityBusy}
                  onClick={() => {
                    openSettings();
                  }}
                >
                  {t("notifications.openSettings")}
                </button>
              )}
              <Switch
                label={t("notifications.liveActivity.title")}
                checked={liveActivityConfig.enabled}
                disabled={liveActivityBusy}
                onChange={(value) => {
                  setLiveActivityBusy(true);
                  setLiveActivityError(null);
                  void setNotificationLiveActivityEnabled(value)
                    .then((applied) => {
                      setLiveActivityConfig((current) =>
                        current ? { ...current, enabled: applied } : current,
                      );
                      refreshShellLiveActivitySettings({ forceResend: applied });
                    })
                    .catch((reason: unknown) => {
                      console.warn("[notifications] update live activity failed", reason);
                      setLiveActivityError(t("notifications.liveActivity.saveFailed"));
                    })
                    .finally(() => setLiveActivityBusy(false));
                }}
              />
            </div>
          }
        />
      )}
      {!shellMode && state === "on" && muted !== undefined && (
        <SettingsRow
          title={t("notifications.muteChildren")}
          description={t("notifications.muteChildrenDescription")}
          control={
            <Switch
              label={t("notifications.muteChildren")}
              checked={muted}
              disabled={busy || testing}
              onChange={(value) => run(() => childSessionMute(value), setMuted)}
            />
          }
        />
      )}
    </>
  );
}
