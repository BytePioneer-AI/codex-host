/** General → Display preferences owned by Workspace tabs, saved only by ConfigForms. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type TransitionEvent } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  Menu,
  SettingsRow,
  Switch,
  Tag,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  DEFAULT_TAB_IDLE_TIMEOUT_MINUTES,
  TAB_IDLE_TIMEOUT_OPTIONS,
  type RecentNavigationSettings,
} from "./recent-navigation-settings.ts";
import css from "./RecentNavigationRow.module.css";

export interface RecentNavigationRowInjected {
  hooks: { preference: HostObservable<ConfigFormSnapshot<RecentNavigationSettings>> };
  setEnabled: (enabled: boolean) => Promise<boolean>;
  setIdleTimeout: (minutes: number) => Promise<boolean>;
}

export function RecentNavigationRow({
  usePreference,
  setEnabled,
  setIdleTimeout,
  t,
}: PropsRuntime<"settings.general.item"> &
  PropsLocale<"workspace"> &
  InjectFace<RecentNavigationRowInjected>) {
  const preference = usePreference((value) => value.value);
  const enabled = preference?.showRecentVisits ?? true;
  const minutes = preference?.tabIdleTimeoutMinutes ?? DEFAULT_TAB_IDLE_TIMEOUT_MINUTES;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [timeoutPhase, setTimeoutPhase] = useState<"closed" | "entering" | "open" | "closing">(
    () => (enabled ? "open" : "closed"),
  );
  const timeoutWrapRef = useRef<HTMLDivElement>(null);
  const prevEnabledRef = useRef(enabled);
  const saving = useRef(false);
  const timeoutId = useId();
  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);
  useLayoutEffect(() => {
    const wasEnabled = prevEnabledRef.current;
    prevEnabledRef.current = enabled;
    if (enabled === wasEnabled) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (enabled) {
      setTimeoutPhase(reduced ? "open" : "entering");
    } else {
      setTimeoutPhase(reduced ? "closed" : "closing");
    }
  }, [enabled]);
  useEffect(() => {
    if (timeoutPhase === "entering") {
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        timeoutWrapRef.current?.getBoundingClientRect();
        inner = requestAnimationFrame(() => {
          setTimeoutPhase("open");
        });
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    if (timeoutPhase === "closing") {
      const timer = window.setTimeout(() => {
        setTimeoutPhase("closed");
      }, 240);
      return () => {
        window.clearTimeout(timer);
      };
    }
    return undefined;
  }, [timeoutPhase]);
  const handleTimeoutTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      timeoutPhase === "closing" &&
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows"
    ) {
      setTimeoutPhase("closed");
    }
  };
  const label = (value: number): string =>
    value === 0
      ? t("recent.timeout.off")
      : value >= 120 && value % 60 === 0
        ? t("recent.timeout.hours", { n: value / 60 })
        : t("recent.timeout.minutes", { n: value });
  const save = (write: () => Promise<boolean>): void => {
    if (saving.current) return;
    saving.current = true;
    setOpen(false);
    setBusy(true);
    setFailed(false);
    void Promise.resolve()
      .then(write)
      .then((saved) => setFailed(!saved))
      .catch(() => setFailed(true))
      .finally(() => {
        saving.current = false;
        setBusy(false);
      });
  };
  return (
    <div>
      <SettingsRow
        title={t("recent.settings.title")}
        titleAccessory={<Tag tone="neutral">{t("recent.settings.mobile")}</Tag>}
        description={failed ? t("recent.settings.error") : t("recent.settings.description")}
        descriptionTone={failed ? "error" : "default"}
        descriptionRole={failed ? "alert" : undefined}
        control={
          <Switch
            checked={enabled}
            disabled={busy}
            label={`${t("recent.settings.title")} · ${t("recent.settings.mobile")}`}
            onChange={(next) => save(() => setEnabled(next))}
          />
        }
      />
      {timeoutPhase !== "closed" && (
        <div
          ref={timeoutWrapRef}
          className={css.timeoutWrap}
          data-phase={timeoutPhase}
          aria-hidden={timeoutPhase === "closing" || undefined}
          onTransitionEnd={handleTimeoutTransitionEnd}
        >
          <div className={css.timeoutInner}>
            <SettingsRow
              className={css.timeoutRow}
              title={t("recent.timeout.title")}
              titleId={`${timeoutId}-label`}
              control={
                <Menu
                  className={css.menu}
                  open={open && enabled && !busy}
                  onClose={() => setOpen(false)}
                  items={TAB_IDLE_TIMEOUT_OPTIONS.map((value) => ({
                    id: String(value),
                    label:
                      value === DEFAULT_TAB_IDLE_TIMEOUT_MINUTES
                        ? t("recent.timeout.default", { value: label(value) })
                        : label(value),
                  }))}
                  selectedId={String(minutes)}
                  onSelect={(id) => {
                    const value = TAB_IDLE_TIMEOUT_OPTIONS.find((option) => String(option) === id);
                    if (value !== undefined) save(() => setIdleTimeout(value));
                  }}
                  align="end"
                  portal
                  anchor={
                    <button
                      type="button"
                      className={clsx(settingsControlStyles.trigger, css.selector)}
                      disabled={!enabled || busy || timeoutPhase === "closing"}
                      aria-labelledby={`${timeoutId}-label ${timeoutId}-value`}
                      aria-haspopup="menu"
                      aria-expanded={open && enabled && !busy}
                      onClick={() => setOpen((value) => !value)}
                    >
                      <span id={`${timeoutId}-value`}>{label(minutes)}</span>
                      <IconChevronDownOutlineRegular
                        size={14}
                        className={
                          open && enabled && !busy
                            ? settingsControlStyles.chevronOpen
                            : settingsControlStyles.chevron
                        }
                      />
                    </button>
                  }
                />
              }
            />
          </div>
        </div>
      )}
    </div>
  );
}
