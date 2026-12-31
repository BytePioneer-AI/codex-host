import type { HarnessAuthAccount } from "@codexhost/shared-contracts";

import { accountDisplayText } from "./account-privacy.js";
import { resolveCachedQuotaSummary, type HarnessAuthMessages } from "./harness-auth-messages.js";

export function createAuthAccountInfo(
  document: Document,
  account: HarnessAuthAccount,
  messages: HarnessAuthMessages,
  options: { hideEmails: boolean; current: boolean; needsVerification: boolean },
): HTMLElement {
  const { hideEmails, current, needsVerification } = options;
  const info = document.createElement("div");
  info.className = "min-w-0 flex-1";

  const primaryLine = document.createElement("div");
  primaryLine.className = "flex min-w-0 flex-wrap items-center gap-1.5";

  const displayLabel = accountDisplayText(account.label, hideEmails);
  const displayEmail = account.email ? accountDisplayText(account.email, hideEmails) : null;

  const nameEl = document.createElement("span");
  nameEl.className = "truncate text-xs font-medium text-settings-text";
  nameEl.textContent = displayLabel;
  nameEl.title = displayLabel;
  primaryLine.append(nameEl);

  if (current) {
    const currentBadge = document.createElement("span");
    currentBadge.dataset.harnessAuthCurrent = "true";
    currentBadge.className =
      "inline-flex shrink-0 items-center gap-1 rounded-full border border-settings-border bg-settings-surface px-1.5 py-0.5 text-[10px] leading-3.5 font-medium";
    if (needsVerification) {
      currentBadge.className += " text-settings-muted";
      currentBadge.textContent = messages.currentBadge;
    } else {
      currentBadge.className += " text-settings-success";
      const dot = document.createElement("span");
      dot.className = "size-1.5 rounded-full bg-settings-success";
      currentBadge.append(dot, messages.currentBadge);
    }
    primaryLine.append(currentBadge);
  }

  if (account.plan) {
    const planBadge = document.createElement("span");
    planBadge.className =
      "inline-flex shrink-0 items-center rounded-md border border-settings-border bg-settings-inset px-1.5 py-0.5 text-[10px] leading-3.5 font-medium text-settings-muted";
    planBadge.textContent = account.plan;
    primaryLine.append(planBadge);
  }

  info.append(primaryLine);

  const metaParts: string[] = [];
  if (displayEmail && displayEmail !== displayLabel) metaParts.push(displayEmail);
  if (account.provider) metaParts.push(account.provider);
  const resolvedQuotaSummary = resolveCachedQuotaSummary(account.cachedQuotaSummary, messages);
  if (resolvedQuotaSummary) metaParts.push(resolvedQuotaSummary.text);
  if (metaParts.length > 0) {
    const metaEl = document.createElement("div");
    metaEl.className = "mt-0.5 truncate text-[11px] leading-4 text-settings-muted tabular-nums";
    metaEl.textContent = metaParts.join(" · ");
    info.append(metaEl);
  }
  return info;
}
