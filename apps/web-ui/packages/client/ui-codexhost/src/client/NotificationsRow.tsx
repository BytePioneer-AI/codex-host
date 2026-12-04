/** Settings row that turns notifications on or off for this browser or native shell. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { pushApi } from "./api.ts";
import {
  disableNotifications,
  enableNotifications,
  notificationState,
  sendTestNotification,
  type NotificationState,
} from "./notifications.ts";
import { getShellNotificationBridge } from "./shell-notifications.ts";
import css from "./NotificationsRow.module.css";

export type NotificationsRowProps = PropsRuntime<"settings.general.item"> &
  PropsLocale<"codexhostImport">;

/**
 * Render the notification toggle with its current browser or native-shell state.
 * @param props - slot props with the locale seat.
 * @returns the row.
 */
export function NotificationsRow({ t }: NotificationsRowProps): ReactNode {
  const [state, setState] = useState<NotificationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testSent, setTestSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suppressSubagent, setSuppressSubagent] = useState<boolean | null>(null);
  const [subagentBusy, setSubagentBusy] = useState(false);
  const [subagentError, setSubagentError] = useState<string | null>(null);
  const subagentRequestSeq = useRef(0);
  const bridge = getShellNotificationBridge();
  const shellMode = bridge !== undefined;
  const openSystemSettings = bridge?.openSystemSettings;

  useEffect(() => {
    const refresh = () => {
      void notificationState().then(setState, () => {
        setState("unsupported");
      });
      const seq = ++subagentRequestSeq.current;
      void pushApi.preferences().then(
        (prefs) => {
          if (subagentRequestSeq.current === seq) {
            setSuppressSubagent(prefs.suppressSubagentNotifications === true);
          }
        },
        () => {
          // Older servers without codexhost/pushPreferences omit the subagent filter row.
        },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
    };
  }, [shellMode]);

  const run = (action: () => Promise<NotificationState>): void => {
    setBusy(true);
    setError(null);
    setTestSent(false);
    action().then(
      (next) => {
        setState(next);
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
          : (`notifications.${state}` as const);
  const description =
    error ??
    (testSent ? t("notifications.testSent") : descriptionKey === null ? "" : t(descriptionKey));

  const test = (): void => {
    setTesting(true);
    setError(null);
    setTestSent(false);
    void sendTestNotification({
      title: t("notifications.testTitle"),
      body: t("notifications.testBody"),
    })
      .then((sent) => {
        if (sent) setTestSent(true);
        else setError(t("notifications.testNotSent"));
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

  const toggleSuppressSubagent = (): void => {
    if (suppressSubagent === null) return;
    const next = !suppressSubagent;
    const seq = ++subagentRequestSeq.current;
    setSubagentBusy(true);
    setSubagentError(null);
    void pushApi
      .setPreferences({ suppressSubagentNotifications: next })
      .then(
        (prefs) => {
          if (subagentRequestSeq.current === seq) {
            setSuppressSubagent(prefs.suppressSubagentNotifications === true);
          }
        },
        () => {
          if (subagentRequestSeq.current === seq) {
            setSubagentError(t("notifications.subagent.failed"));
          }
        },
      )
      .finally(() => setSubagentBusy(false));
  };

  return (
    <>
      <div className={css.row}>
        <div className={css.rowText}>
          <div className={css.title}>{t("notifications.title")}</div>
          <div
            className={css.desc}
            role={error !== null ? "alert" : testSent ? "status" : undefined}
          >
            {description}
          </div>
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
                run(state === "on" ? disableNotifications : enableNotifications);
              }}
            >
              {state === "on" ? t("notifications.disable") : t("notifications.enable")}
            </button>
          </div>
        )}
      </div>
      {suppressSubagent !== null && (
        <div className={css.row}>
          <div className={css.rowText}>
            <div className={css.title}>{t("notifications.subagent.title")}</div>
            <div className={css.desc} role={subagentError !== null ? "alert" : undefined}>
              {subagentError ??
                t(suppressSubagent ? "notifications.subagent.on" : "notifications.subagent.off")}
            </div>
          </div>
          <div className={css.actions}>
            <button
              type="button"
              className={css.button}
              disabled={subagentBusy}
              aria-pressed={suppressSubagent}
              onClick={() => {
                toggleSuppressSubagent();
              }}
            >
              {t(suppressSubagent ? "notifications.disable" : "notifications.enable")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
