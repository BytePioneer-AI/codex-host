import {
  QUOTA_REMINDER_CHANGE_EVENT,
  QUOTA_REMINDER_PRESET_THRESHOLDS,
  QUOTA_REMINDER_THRESHOLD_STORAGE_KEY,
  evaluateLowQuotaWindows,
  normalizeQuotaReminderThreshold,
  type AccountCreditsSnapshot,
  type QuotaReminderThreshold,
} from "@codexhost/shared-contracts";

import { creditsPeriodLabel } from "./accounts-usage.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface AccountsQuotaReminderController {
  readonly control: HTMLElement;
  getThreshold(): QuotaReminderThreshold;
  dispose(): void;
}

export interface LowQuotaStandbyExpandAction {
  readonly count: number;
  readonly onExpand: () => void;
}

/**
 * Creates the Accounts & Quotas page header with an optional trailing control (such as the
 * low-quota reminder threshold selector).
 */
export function createAccountsPageHeader(
  document: Document,
  messages: RendererSettingsMessages,
  trailingControl?: HTMLElement,
): HTMLElement {
  const header = document.createElement("div");
  header.className = "settings-account-header";
  const copy = document.createElement("div");
  const heading = document.createElement("h1");
  heading.className = "settings-section-label";
  heading.textContent = messages.pageLabels.accounts;
  const description = document.createElement("p");
  description.className = "settings-page-description";
  description.textContent = messages.accountsDescription;
  copy.append(heading, description);
  header.append(copy);
  if (trailingControl) header.append(trailingControl);
  return header;
}

/**
 * Manages the persisted low-quota reminder threshold selector on the Accounts & Quotas page
 * and stays synchronized with Web General Settings / other tabs via custom and storage events.
 */
export function createAccountsQuotaReminderController(
  document: Document,
  messages: RendererSettingsMessages,
  onThresholdChanged: () => void,
): AccountsQuotaReminderController {
  let inMemoryThreshold: QuotaReminderThreshold | null = null;
  let disposed = false;

  const readThreshold = (): QuotaReminderThreshold => {
    try {
      const storage = document.defaultView?.localStorage;
      if (storage) {
        const stored = storage.getItem(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY);
        if (stored !== null) return normalizeQuotaReminderThreshold(stored);
      }
    } catch {
      // Fall back to in-memory selection when browser storage is restricted.
    }
    return inMemoryThreshold ?? normalizeQuotaReminderThreshold(undefined);
  };

  const writeThreshold = (threshold: QuotaReminderThreshold): void => {
    inMemoryThreshold = threshold;
    try {
      document.defaultView?.localStorage?.setItem(
        QUOTA_REMINDER_THRESHOLD_STORAGE_KEY,
        String(threshold),
      );
    } catch {
      // Keep the current tab synchronized even when persistence is unavailable.
    }
    try {
      if (typeof CustomEvent === "function") {
        document.defaultView?.dispatchEvent(
          new CustomEvent(QUOTA_REMINDER_CHANGE_EVENT, { detail: { threshold } }),
        );
      }
    } catch {
      // Event dispatch is best-effort in restricted contexts.
    }
  };

  let currentThreshold = readThreshold();

  const control = document.createElement("div");
  control.className = "settings-account-quota-reminder";
  control.dataset.quotaReminderControl = "accounts";

  const label = document.createElement("span");
  label.className = "settings-account-quota-reminder__label";
  label.textContent = messages.harnessAuth.lowQuotaReminderLabel;

  const group = document.createElement("div");
  group.className = "settings-account-display-controls settings-account-quota-reminder__group";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", messages.harnessAuth.lowQuotaReminderLabel);

  const buttons = new Map<QuotaReminderThreshold, HTMLButtonElement>();
  const syncPressed = (): void => {
    for (const [preset, button] of buttons) {
      button.setAttribute("aria-pressed", String(preset === currentThreshold));
    }
  };

  for (const preset of QUOTA_REMINDER_PRESET_THRESHOLDS) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.quotaReminderThreshold = String(preset);
    button.textContent = preset === 0 ? messages.harnessAuth.lowQuotaThresholdOff : `${preset}%`;
    button.addEventListener("click", () => {
      if (preset === currentThreshold) return;
      currentThreshold = preset;
      writeThreshold(preset);
      syncPressed();
      onThresholdChanged();
    });
    buttons.set(preset, button);
    group.append(button);
  }
  syncPressed();
  control.append(label, group);

  const syncFromExternal = (next: QuotaReminderThreshold): void => {
    if (disposed) return;
    inMemoryThreshold = next;
    if (next === currentThreshold) return;
    currentThreshold = next;
    syncPressed();
    onThresholdChanged();
  };

  const onCustomChange = (event: Event): void => {
    const value = (event as CustomEvent<{ threshold?: unknown }>).detail?.threshold;
    syncFromExternal(
      value === undefined ? readThreshold() : normalizeQuotaReminderThreshold(value),
    );
  };
  const onStorageChange = (event: StorageEvent): void => {
    if (event.key === QUOTA_REMINDER_THRESHOLD_STORAGE_KEY) {
      syncFromExternal(readThreshold());
    }
  };

  document.defaultView?.addEventListener?.(QUOTA_REMINDER_CHANGE_EVENT, onCustomChange);
  document.defaultView?.addEventListener?.("storage", onStorageChange);

  return {
    control,
    getThreshold: () => currentThreshold,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      document.defaultView?.removeEventListener?.(QUOTA_REMINDER_CHANGE_EVENT, onCustomChange);
      document.defaultView?.removeEventListener?.("storage", onStorageChange);
    },
  };
}

/**
 * Renders an inline non-blocking low-quota reminder banner from an already-observed snapshot.
 * Never triggers probes or automatic account switching.
 */
export function renderLowQuotaAlertBanner(
  document: Document,
  credits: AccountCreditsSnapshot | null | undefined,
  threshold: QuotaReminderThreshold | undefined,
  messages: RendererSettingsMessages,
  standbyExpand?: LowQuotaStandbyExpandAction,
): HTMLElement | null {
  if (!credits || threshold === undefined || threshold <= 0) return null;
  const lowWindows = evaluateLowQuotaWindows(credits, threshold, messages.locale, (period) =>
    creditsPeriodLabel(period, messages),
  );
  if (lowWindows.length === 0) return null;

  const banner = document.createElement("div");
  banner.className = "settings-account-low-quota";
  banner.dataset.accountLowQuota = "true";
  banner.setAttribute("role", "status");

  const copy = document.createElement("span");
  copy.className = "settings-account-low-quota__copy";
  const topSummary = lowWindows
    .slice(0, 2)
    .map((item) => `${item.label} ${Math.round(item.remainingPercent)}%`)
    .join(" · ");
  const summaryText =
    lowWindows.length > 2
      ? `${topSummary} ${messages.harnessAuth.lowQuotaAlertMore.replace(
          "{count}",
          String(lowWindows.length - 2),
        )}`
      : topSummary;
  copy.append(
    createRendererSettingsIcon("alert", 13),
    messages.harnessAuth.lowQuotaAlertSummary
      .replace("{summary}", summaryText)
      .replace("{threshold}", String(threshold)),
  );
  banner.append(copy);

  if (standbyExpand && standbyExpand.count > 0) {
    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "settings-account-low-quota__action";
    expandBtn.dataset.accountsAction = "expand-standby-from-alert";
    expandBtn.textContent = messages.harnessAuth.lowQuotaExpandStandby.replace(
      "{count}",
      String(standbyExpand.count),
    );
    expandBtn.addEventListener("click", () => {
      standbyExpand.onExpand();
    });
    banner.append(expandBtn);
  }

  return banner;
}
