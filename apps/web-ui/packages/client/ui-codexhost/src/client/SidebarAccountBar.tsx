/** Compact sidebar-footer account trigger paired with quick icon buttons. */
import { useEffect, useState, type ReactNode } from "react";
import { LaptopPhoneSyncIcon, UserIcon } from "@hugeicons/core-free-icons";
import { IconSettingsOutlineMedium, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  accountApi,
  accountInitials,
  subscribeAccountAuthUpdatedEvent,
  type AccountStatus,
} from "./account-api.ts";
import css from "./SidebarAccountBar.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];

export interface SidebarAccountBarProps {
  readonly connected: boolean;
  readonly settingsOpen: boolean;
  readonly settingsLabel: string;
  readonly settingsShortcut?:
    { readonly keys: readonly string[]; readonly aria: string } | undefined;
  readonly updateAvailable: boolean;
  readonly readyVersion: string | null;
  readonly onOpenAccount: () => void;
  readonly onOpenAnnualReport?: () => void;
  readonly onOpenRemoteAccess: () => void;
  readonly onOpenSettings: () => void;
  readonly trailing?: ReactNode;
  readonly t: Translate;
}

function SidebarAvatar({ status }: { readonly status: AccountStatus | null }): ReactNode {
  const user = status?.state === "signed-in" ? status.user : null;
  const avatarUrl = user?.avatarUrl ?? null;
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [avatarUrl]);

  if (user !== null && avatarUrl !== null && avatarUrl.length > 0 && !imageFailed) {
    return (
      <span className={css.avatar} aria-hidden="true">
        <img
          className={css.avatarImage}
          src={avatarUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setImageFailed(true)}
        />
      </span>
    );
  }

  if (user !== null) {
    return (
      <span className={css.avatar} aria-hidden="true">
        <span className={css.avatarInitials}>{accountInitials(user.displayName, user.email)}</span>
      </span>
    );
  }

  return (
    <span className={css.avatar} aria-hidden="true">
      <UiIcon icon={UserIcon} size={14} className={css.avatarIcon} />
    </span>
  );
}

/**
 * Render the expanded sidebar footer: left account avatar/name entry and right
 * compact icon actions (CLI hint slot, remote access shortcut, and settings gear).
 */
export function SidebarAccountBar({
  connected,
  settingsOpen,
  settingsLabel,
  settingsShortcut,
  updateAvailable,
  readyVersion,
  onOpenAccount,
  onOpenAnnualReport,
  onOpenRemoteAccess,
  onOpenSettings,
  trailing,
  t,
}: SidebarAccountBarProps): ReactNode {
  const [status, setStatus] = useState<AccountStatus | null>(null);

  useEffect(() => {
    if (!connected) return;
    let active = true;
    const controller = new AbortController();
    const refresh = (): void => {
      void accountApi
        .status({ signal: controller.signal })
        .then((next) => {
          if (active) setStatus(next);
        })
        .catch(() => undefined);
    };
    refresh();
    const unsub = subscribeAccountAuthUpdatedEvent(() => {
      refresh();
    });
    return () => {
      active = false;
      controller.abort();
      unsub();
    };
  }, [connected, settingsOpen]);

  const signedInUser = status?.state === "signed-in" ? status.user : null;
  const isSigningIn = status?.state === "signing-in";
  const accountLabel =
    signedInUser !== null
      ? signedInUser.displayName
      : isSigningIn
        ? t("accountSync.sidebarSigningIn")
        : t("accountSync.sidebarSignedOut");

  return (
    <div className={css.bar} data-sidebar-account-bar="">
      <Tooltip disabled={settingsOpen} label={t("accountSync.title")} side="top" align="start">
        <button
          type="button"
          className={css.accountButton}
          data-sidebar-account-state={status?.state ?? "signed-out"}
          aria-label={accountLabel}
          onClick={onOpenAccount}
        >
          <SidebarAvatar status={status} />
          <span className={css.accountLabel}>{accountLabel}</span>
        </button>
      </Tooltip>

      <div className={css.actions}>
        {onOpenAnnualReport ? (
          <Tooltip disabled={settingsOpen} label={t("annualReport.tooltip")} side="top" align="end">
            <button
              type="button"
              className={css.annualButton}
              data-sidebar-annual-report=""
              aria-label={t("annualReport.tooltip")}
              onClick={onOpenAnnualReport}
            >
              <svg
                className={css.annualIcon}
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.45"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M2.5 5.2A1.2 1.2 0 0 1 3.7 4h8.6a1.2 1.2 0 0 1 1.2 1.2v1.3a1.5 1.5 0 0 0 0 3v1.3a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V9.5a1.5 1.5 0 0 0 0-3V5.2Z" />
                <path d="M9.5 4.4v7.2" strokeDasharray="1.5 1.8" />
              </svg>
              <span className={css.annualLabel}>{t("annualReport.button")}</span>
            </button>
          </Tooltip>
        ) : null}

        {trailing}

        <Tooltip disabled={settingsOpen} label={t("remoteAccess")} side="top" align="end">
          <button
            type="button"
            className={css.iconButton}
            aria-label={t("remoteAccess")}
            onClick={onOpenRemoteAccess}
          >
            <UiIcon icon={LaptopPhoneSyncIcon} size={16} />
          </button>
        </Tooltip>

        <Tooltip
          disabled={settingsOpen}
          label={settingsLabel}
          shortcutKeys={settingsShortcut?.keys}
          side="top"
          align="end"
        >
          <button
            type="button"
            className={css.iconButton}
            data-update-available={updateAvailable || undefined}
            data-update-ready={readyVersion ? "true" : undefined}
            aria-label={settingsLabel}
            aria-keyshortcuts={settingsShortcut?.aria}
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
            onClick={onOpenSettings}
          >
            <span className={css.iconWrap}>
              <IconSettingsOutlineMedium size={16} />
              {updateAvailable ? <span className={css.badge} aria-hidden="true" /> : null}
            </span>
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
