import { useState, type CSSProperties, type RefObject } from "react";
import { ChevronRight, EyeOff, RefreshCw } from "lucide-react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { DisclosureRow, MenuSurface, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatAccountCreditBalance,
  formatAccountCreditsCompactCountdown,
} from "@codexhost/shared-contracts/constants";
import {
  formatCompactBalance,
  formatCompactPercent,
  type OpsAccountQuota,
  type QuotaTone,
} from "./ops-strip-model.ts";
import type { HiddenQuotaOrbAccount } from "./ops-preferences-store.ts";
import { RoleHarnessIcon } from "./roles/RoleHarnessIcon.tsx";
import css from "./QuotaFloatingOrb.module.css";

type QuotaOrbPopoverProps = Pick<PropsLocale<"codexhostImport">, "t"> & {
  /** Anchored, viewport-clamped position assigned by the parent dock layout. */
  readonly style: CSSProperties;
  readonly animateSide: "top" | "bottom" | "left" | "right";
  readonly leaving?: boolean;
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly locale: string;
  readonly nowMs: number;
  readonly refreshing: boolean;
  readonly enabledAccounts: readonly OpsAccountQuota[];
  readonly hiddenEntries: readonly HiddenQuotaOrbAccount[];
  readonly duplicateHarnessIds: ReadonlySet<string>;
  /** Every account is hidden: the collapsed section is the popover's only content. */
  readonly allHidden: boolean;
  readonly runFetch: (options?: {
    readonly refresh?: boolean;
    readonly allowCredentialRefresh?: boolean;
  }) => void;
  readonly hideOrb: () => void;
  readonly hideAccount: (account: OpsAccountQuota) => void;
  readonly showAccount: (entry: HiddenQuotaOrbAccount) => void;
  readonly openAccounts: () => void;
};

function toneCssVar(tone: QuotaTone): string {
  if (tone === "critical") return "var(--orb-tone-critical)";
  if (tone === "warn") return "var(--orb-tone-warn)";
  return "var(--orb-tone-normal)";
}

function accountHeadingDetail(
  account: OpsAccountQuota,
  duplicateHarnessIds: ReadonlySet<string>,
): string | undefined {
  if (duplicateHarnessIds.has(account.harnessId) && account.accountLabel) {
    return account.accountLabel;
  }
  return account.plan;
}

/** The quota orb's account popover: per-account visibility switches plus the hidden section. */
export function QuotaOrbPopover({
  t,
  style,
  animateSide,
  leaving = false,
  popoverRef,
  locale,
  nowMs,
  refreshing,
  enabledAccounts,
  hiddenEntries,
  duplicateHarnessIds,
  allHidden,
  runFetch,
  hideOrb,
  hideAccount,
  showAccount,
  openAccounts,
}: QuotaOrbPopoverProps) {
  const [hiddenSectionOpen, setHiddenSectionOpen] = useState(false);
  return (
    <MenuSurface
      ref={popoverRef}
      className={css.popover}
      animateSide={animateSide}
      animateAlign="center"
      leaving={leaving}
      data-quota-orb-popover=""
      role="dialog"
      aria-label={t("opsStrip.popoverTitle")}
      style={style}
    >
      <div className={css.popoverHeader}>
        <div className={css.popoverTitleGroup}>
          <span className={css.popoverTitle}>{t("opsStrip.popoverTitle")}</span>
          <span className={css.popoverHint}>{t("usage.quota.remaining")}</span>
        </div>
        <div className={css.popoverHeaderActions}>
          <button
            type="button"
            className={css.iconAction}
            data-spinning={refreshing || undefined}
            aria-label={t("opsStrip.refresh")}
            title={t("opsStrip.refresh")}
            disabled={refreshing}
            onClick={() => runFetch({ refresh: true })}
          >
            <RefreshCw size={13} strokeWidth={1.7} aria-hidden="true" />
          </button>
          <button type="button" className={css.linkAction} onClick={openAccounts}>
            <span>{t("opsStrip.manageAccounts")}</span>
            <ChevronRight size={12} strokeWidth={1.7} className={css.chevron} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className={css.accountList}>
        {enabledAccounts.map((account) => {
          const detail = accountHeadingDetail(account, duplicateHarnessIds);
          // Placeholder entries from a session live merge carry no stable identity; hiding
          // one would persist a bogus key, so they expose no switch.
          const isLivePlaceholder = account.id.endsWith(":live");
          return (
            <section key={account.id} className={css.accountBlock}>
              <div className={css.accountHead}>
                <span className={css.accountIcon} aria-hidden="true">
                  <RoleHarnessIcon harnessId={account.harnessId} size={14} />
                </span>
                <span className={css.accountName}>{account.harnessName}</span>
                {detail ? <span className={css.accountMeta}>{detail}</span> : null}
                {isLivePlaceholder ? null : (
                  <span
                    className={css.accountHeadSwitch}
                    data-quota-orb-account-toggle={account.accountKey}
                  >
                    <Switch
                      checked
                      label={`${account.harnessName}${detail ? ` ${detail}` : ""} · ${t("opsStrip.orbAccountShow")}`}
                      onChange={() => hideAccount(account)}
                    />
                  </span>
                )}
              </div>

              {account.windows.length > 0 ? (
                <div className={css.windowList}>
                  {account.windows.map((window, index) => {
                    const resetCountdown =
                      window.resetsAt === undefined
                        ? null
                        : formatAccountCreditsCompactCountdown(window.resetsAt, locale, nowMs);
                    const labelText = window.scopeLabel
                      ? `${window.scopeLabel} · ${window.label}`
                      : window.label;
                    return (
                      <div
                        key={`${window.scopeLabel ?? ""}:${window.label}:${String(index)}`}
                        className={css.windowRow}
                        data-tone={window.tone}
                        style={{ "--orb-row-tone": toneCssVar(window.tone) } as CSSProperties}
                      >
                        <div className={css.windowMeta}>
                          <span className={css.windowLabelGroup}>
                            <span className={css.windowLabel}>{labelText}</span>
                            {resetCountdown ? (
                              <span className={css.windowReset}>{resetCountdown}</span>
                            ) : null}
                          </span>
                          <span className={css.windowValue}>
                            {window.emptyCap ? "—" : formatCompactPercent(window.remainingPercent)}
                          </span>
                        </div>
                        <div
                          className={css.progressTrack}
                          role="progressbar"
                          aria-label={`${account.harnessName} ${labelText}`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(window.remainingPercent)}
                        >
                          <span
                            className={css.progressFill}
                            style={{
                              width: window.emptyCap
                                ? "0%"
                                : `${Math.min(100, Math.max(0, window.remainingPercent))}%`,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {(() => {
                const creditBalanceText = formatAccountCreditBalance(account.creditBalance, locale);
                return creditBalanceText ? (
                  <div className={css.balanceRow} data-quota-orb-credit-balance="">
                    <span className={css.windowLabel}>{t("usage.creditBalance")}</span>
                    <span className={css.balanceValue}>{creditBalanceText}</span>
                  </div>
                ) : null;
              })()}

              {account.balance ? (
                <div className={css.balanceRow}>
                  <span className={css.windowLabel}>
                    {account.balance.label ?? t("opsStrip.balance")}
                  </span>
                  <span className={css.balanceValue}>
                    {formatCompactBalance(account.balance, locale)}
                  </span>
                </div>
              ) : null}
            </section>
          );
        })}
        {hiddenEntries.length > 0 ? (
          <div className={css.hiddenSection} data-quota-orb-hidden-section="">
            <DisclosureRow
              icon={
                <EyeOff
                  size={13}
                  strokeWidth={1.7}
                  className={css.hiddenSectionIcon}
                  aria-hidden="true"
                />
              }
              title={t("opsStrip.orbHiddenSection")}
              // With every account hidden this section is the only content, so it opens
              // expanded and the recovery list is one step away.
              open={allHidden || hiddenSectionOpen}
              expandable
              expandOnRowClick
              onToggle={() => setHiddenSectionOpen((open) => !open)}
              collapsedContent={<span className={css.hiddenCount}>{hiddenEntries.length}</span>}
            >
              {hiddenEntries.map((entry) => (
                <div key={entry.key} className={css.hiddenRow}>
                  <span className={css.accountIcon} aria-hidden="true">
                    <RoleHarnessIcon harnessId={entry.harnessId} size={14} />
                  </span>
                  <span className={css.hiddenName}>{entry.accountLabel ?? entry.harnessName}</span>
                  {entry.accountLabel ? (
                    <span className={css.hiddenHarness}>{entry.harnessName}</span>
                  ) : null}
                  <span className={css.accountHeadSwitch} data-quota-orb-account-toggle={entry.key}>
                    <Switch
                      checked={false}
                      label={`${entry.accountLabel ?? entry.harnessName}${entry.accountLabel ? ` ${entry.harnessName}` : ""} · ${t("opsStrip.orbAccountShow")}`}
                      onChange={() => showAccount(entry)}
                    />
                  </span>
                </div>
              ))}
            </DisclosureRow>
          </div>
        ) : null}
      </div>

      <div className={css.popoverFooter}>
        <span className={css.dragHint}>{t("opsStrip.orbDragHint")}</span>
        <button type="button" className={css.muteAction} data-quota-orb-hide="" onClick={hideOrb}>
          {t("opsStrip.orbHide")}
        </button>
      </div>
    </MenuSurface>
  );
}
