/** Settings row that turns notifications on or off for this browser or native shell. */
import { useEffect, useId, useState, type ReactNode } from "react";
import { SegmentedControl, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  disableNotifications,
  enableNotifications,
  notificationBadgeMode,
  notificationFlashTaskbarState,
  notificationState,
  sendTestNotification,
  setNotificationFlashTaskbar,
  setNotificationMode,
  type NotificationState,
} from "./notifications.ts";
import { refreshShellBadge, refreshShellBadgeSettings } from "./shell-badge.ts";
import {
  getAndroidNotificationPort,
  getShellNotificationBridge,
  type ShellNotificationMode,
} from "./shell-notifications.ts";
import css from "./NotificationsRow.module.css";

export type NotificationsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport">;

/** How long a badge-mode test stays on the application icon before the real count returns. */
const BADGE_PREVIEW_MS = 3000;

/**
 * Render the notification toggle with its current browser or native-shell state.
 * Native shells that can badge their icon also offer the reminder style below the toggle.
 * @param props - slot props with the locale seat.
 * @returns the row.
 */
export function NotificationsRow(props: NotificationsRowProps): ReactNode {
  const android = getAndroidNotificationPort();
  if (!android) return <StandardNotificationsRow {...props} />;
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{props.t("notifications.title")}</div>
        <div className={css.desc}>{props.t("notifications.android.description")}</div>
      </div>
      <button type="button" className={css.button} onClick={() => android.postMessage("settings")}>
        {props.t("notifications.android.manage")}
      </button>
    </div>
  );
}

function StandardNotificationsRow({ t }: NotificationsRowProps): ReactNode {
  const [state, setState] = useState<NotificationState | null>(null);
  const [mode, setMode] = useState<ShellNotificationMode | undefined>(undefined);
  const [flashTaskbar, setFlashTaskbar] = useState<boolean | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testSent, setTestSent] = useState<"banner" | "badge" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const styleControlId = useId();
  const bridge = getShellNotificationBridge();
  const shellMode = bridge !== undefined;
  const openSystemSettings = bridge?.openSystemSettings;
  const badge = mode === "badge" || mode === "both";

  useEffect(() => {
    const refresh = () => {
      void notificationState().then(setState, () => {
        setState("unsupported");
      });
      if (!shellMode) return;
      void notificationBadgeMode().then(setMode, () => setMode(undefined));
      void notificationFlashTaskbarState().then(setFlashTaskbar, () => setFlashTaskbar(undefined));
    };
    refresh();
    if (!shellMode) return;
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
    };
  }, [shellMode]);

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

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t("notifications.title")}</div>
        <div
          className={css.desc}
          role={error !== null ? "alert" : testSent !== null ? "status" : undefined}
        >
          {description}
        </div>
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
        {shellMode && state === "on" && flashTaskbar !== undefined && (
          <div className={css.flashRow}>
            <span className={css.flashLabel}>{t("notifications.flashTaskbar")}</span>
            <Switch
              checked={flashTaskbar}
              disabled={busy || testing}
              aria-label={t("notifications.flashTaskbar")}
              onChange={(next) => {
                run(() => setNotificationFlashTaskbar(next), setFlashTaskbar);
              }}
            />
          </div>
        )}
      </div>
      {state === "denied" && openSystemSettings !== undefined && (
        <div className={css.actions}>
          <button
            type="button"
            className={css.button}
            disabled={busy || testing}
            onClick={() => {
              openSettings();
            }}
          >
            {t("notifications.openSettings")}
          </button>
        </div>
      )}
      {(state === "off" || state === "on") && (
        <div className={css.actions}>
          {state === "on" && (
            <button
              type="button"
              className={css.button}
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
            className={css.button}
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
      )}
    </div>
  );
}
