import type { MouseEventHandler } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { formatAccountCreditBalance } from "@codexhost/shared-contracts/constants";
import {
  formatCompactBalance,
  formatCompactPercent,
  formatOrbPairLabels,
  selectOrbWindowPair,
  type OpsAccountQuota,
  type OpsQuotaWindow,
} from "./ops-strip-model.ts";
import { RoleHarnessIcon } from "./roles/RoleHarnessIcon.tsx";
import css from "./QuotaFloatingOrb.module.css";

type QuotaOrbButtonProps = Pick<PropsLocale<"codexhostImport">, "t"> & {
  account: OpsAccountQuota;
  settingsOpen: boolean;
  popoverOpen: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
};

function QuotaRing({ radius, quota }: { radius: number; quota?: OpsQuotaWindow | undefined }) {
  return (
    <g data-tone={quota?.tone}>
      <circle className={css.orbRingTrack} cx="14" cy="14" r={radius} />
      {quota && quota.remainingPercent > 0 ? (
        <circle
          className={css.orbRingArc}
          cx="14"
          cy="14"
          r={radius}
          pathLength="100"
          strokeDasharray={`${quota.remainingPercent} 100`}
          transform="rotate(-90 14 14)"
        />
      ) : null}
    </g>
  );
}

function RingIndicator({ ring }: { ring: "outer" | "inner" }) {
  return (
    <svg className={css.ringIndicator} viewBox="0 0 10 10" aria-hidden="true">
      <circle
        className={ring === "outer" ? css.ringIndicatorActive : css.ringIndicatorMuted}
        cx="5"
        cy="5"
        r="4"
      />
      <circle
        className={ring === "inner" ? css.ringIndicatorActive : css.ringIndicatorMuted}
        cx="5"
        cy="5"
        r="2.1"
      />
    </svg>
  );
}

function windowLabel(quota: OpsQuotaWindow): string {
  return quota.scopeLabel ? `${quota.scopeLabel} · ${quota.label}` : quota.label;
}

/** The two radii keep their period identities even when the tighter quota changes. */
export function QuotaOrbButton({
  account,
  t,
  settingsOpen,
  popoverOpen,
  onClick,
}: QuotaOrbButtonProps) {
  const pair = selectOrbWindowPair(account);
  const { tightest, balance, creditBalance } = account;
  const locale = t("usage.dateLocale");
  const value = tightest
    ? formatCompactPercent(tightest.remainingPercent)
    : balance
      ? formatCompactBalance(balance, locale)
      : (formatAccountCreditBalance(creditBalance, locale) ?? "");
  const pairLabels = pair ? formatOrbPairLabels(account, pair) : undefined;
  const readings =
    pair && pairLabels
      ? ([
          {
            ring: "outer" as const,
            shortLabel: pairLabels.outer,
            ariaLabel: t("opsStrip.outerRing", { period: windowLabel(pair.outer) }),
            quota: pair.outer,
          },
          {
            ring: "inner" as const,
            shortLabel: pairLabels.inner,
            ariaLabel: t("opsStrip.innerRing", { period: windowLabel(pair.inner) }),
            quota: pair.inner,
          },
        ] as const)
      : [];
  const description = pair
    ? readings
        .map(
          ({ ariaLabel, quota }) => `${ariaLabel} ${formatCompactPercent(quota.remainingPercent)}`,
        )
        .join(", ")
    : value;

  return (
    <button
      type="button"
      className={css.orbRow}
      data-quota-orb-button={account.harnessId}
      data-dual={pair ? true : undefined}
      data-tone={tightest?.tone}
      tabIndex={settingsOpen ? -1 : undefined}
      aria-haspopup="dialog"
      aria-expanded={popoverOpen}
      aria-label={`${account.harnessName} ${account.deviceSources ? account.deviceSources + " · " : ""}${t("usage.quota.remaining")} ${description}`}
      onClick={onClick}
    >
      <span className={css.orbGauge} aria-hidden="true">
        <svg className={css.orbRing} viewBox="0 0 28 28">
          <QuotaRing radius={pair ? 12.8 : 12.2} quota={pair?.outer ?? tightest} />
          {pair && <QuotaRing radius={9.1} quota={pair.inner} />}
        </svg>
        <span className={css.orbIcon}>
          <RoleHarnessIcon harnessId={account.harnessId} size={pair ? 12 : 15} />
        </span>
      </span>
      <span className={css.orbValueSlot} aria-hidden="true">
        {pair ? (
          readings.map(({ ring, shortLabel, ariaLabel, quota }) => (
            <span className={css.orbReading} key={ring} data-tone={quota.tone}>
              <span className={css.orbPeriod} title={ariaLabel}>
                <RingIndicator ring={ring} />
                <span className={css.orbPeriodLabel}>{shortLabel}</span>
              </span>
              <span className={css.orbValue}>{formatCompactPercent(quota.remainingPercent)}</span>
            </span>
          ))
        ) : (
          <span className={css.orbValue}>{value}</span>
        )}
      </span>
    </button>
  );
}
