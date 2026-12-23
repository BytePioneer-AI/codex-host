import { createPortal } from "react-dom";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  buildQuotaReminderDismissKey,
  type QuotaReminderThreshold,
} from "@codexhost/shared-contracts/constants";
import type { OpsAccountQuota } from "./ops-strip-model.ts";
import css from "./QuotaReminderToast.module.css";

export interface ActiveLowQuotaHit {
  readonly dismissKey: string;
  readonly harnessName: string;
  readonly windowLabel: string;
  readonly remainingPercent: number;
}

export interface ActiveLowQuotaReminder {
  readonly primary: ActiveLowQuotaHit;
  readonly totalHits: number;
  readonly threshold: QuotaReminderThreshold;
  readonly dismissKeys: readonly string[];
}

/**
 * Evaluates low-quota reminders strictly from already-observed orb windows.
 * Never probes standby slots or triggers automatic account switching.
 */
export function selectActiveLowQuotaReminder(
  enabledAccounts: readonly OpsAccountQuota[],
  threshold: QuotaReminderThreshold,
  dismissedKeys: readonly string[],
): ActiveLowQuotaReminder | null {
  if (threshold <= 0 || enabledAccounts.length === 0) return null;
  const dismissed = new Set(dismissedKeys);
  const hits: ActiveLowQuotaHit[] = [];
  for (const account of enabledAccounts) {
    for (const window of account.windows) {
      if (window.emptyCap || !Number.isFinite(window.remainingPercent)) continue;
      if (window.remainingPercent > threshold) continue;
      const windowLabel = window.scopeLabel
        ? `${window.scopeLabel} · ${window.label}`
        : window.label;
      const dismissKey = buildQuotaReminderDismissKey({
        harnessId: account.harnessId,
        accountKey: account.accountKey,
        windowKey: window.windowKey ?? JSON.stringify([null, null, window.period ?? null]),
        resetsAt: window.resetsAt,
      });
      if (dismissed.has(dismissKey)) continue;
      hits.push({
        dismissKey,
        harnessName: account.harnessName,
        windowLabel,
        remainingPercent: window.remainingPercent,
      });
    }
  }
  if (hits.length === 0) return null;
  hits.sort((left, right) => left.remainingPercent - right.remainingPercent);
  return {
    primary: hits[0]!,
    totalHits: hits.length,
    threshold,
    dismissKeys: hits.map((hit) => hit.dismissKey),
  };
}

type QuotaReminderToastProps = Pick<PropsLocale<"codexhostImport">, "t"> & {
  readonly reminder: ActiveLowQuotaReminder;
  readonly onSwitchAccount: () => void;
  readonly onDismiss: (dismissKeys: readonly string[]) => void;
};

/** Non-intrusive low-quota reminder capsule paired with the floating quota orb. */
export function QuotaReminderToast({
  t,
  reminder,
  onSwitchAccount,
  onDismiss,
}: QuotaReminderToastProps) {
  return createPortal(
    <div className={css.toast} data-low-quota-reminder="" role="status" aria-live="polite">
      <div className={css.body}>
        <StateDot state="warning" size={8} className={css.dot} />
        <div className={css.text}>
          <div className={css.title}>
            {t("opsStrip.lowQuotaBanner", {
              harness: reminder.primary.harnessName,
              window: reminder.primary.windowLabel,
              percent: String(Math.round(reminder.primary.remainingPercent)),
              threshold: String(reminder.threshold),
            })}
            {reminder.totalHits > 1
              ? ` ${t("opsStrip.lowQuotaMore", { count: reminder.totalHits - 1 })}`
              : ""}
          </div>
          <div className={css.note}>{t("opsStrip.lowQuotaManualNote")}</div>
        </div>
      </div>
      <div className={css.actions}>
        <Button
          variant="outline"
          size="sm"
          data-low-quota-action="switch"
          onClick={onSwitchAccount}
        >
          {t("opsStrip.lowQuotaSwitchAction")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          data-low-quota-action="dismiss"
          onClick={() => onDismiss(reminder.dismissKeys)}
        >
          {t("opsStrip.lowQuotaDismissAction")}
        </Button>
      </div>
    </div>,
    document.body,
  );
}
