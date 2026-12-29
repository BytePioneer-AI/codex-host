/** Collapsible native iOS & Android app download guidance for mobile access. */
import { useId, useState, type ReactNode } from "react";
import {
  AltArrowDownIcon,
  DownloadMinimalisticIcon,
  LinkSquareIcon,
} from "@solar-icons/react/linear";
import {
  Button,
  SettingsRow,
  Tag,
  settingsControlStyles,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { QrCode } from "./QrCode.tsx";
import css from "./ConnectDevicesSection.module.css";

export const MOBILE_APP_QR_URL = "https://chost.dev/m";
export const IOS_TESTFLIGHT_URL = "https://testflight.apple.com/join/9MjUuuSy";
export const ANDROID_APK_DOWNLOAD_URL =
  "https://ext-stats.chost.dev/dl/latest/codexhost-android.apk";

export function MobileGuideCard({ t }: { t: PropsLocale<"codexhostImport">["t"] }): ReactNode {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  return (
    <SettingsRow
      title={t("connectDevices.mobile.title")}
      description={t("connectDevices.mobile.collapsedHint")}
      mainClassName={css.expandableRowMain}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button, a, input")) return;
        setOpen((prev) => !prev);
      }}
      control={
        <Button
          variant="ghost"
          size="sm"
          className={css.chevronBtn}
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={t("connectDevices.mobile.title")}
          onClick={() => setOpen((prev) => !prev)}
        >
          <UiIcon
            icon={AltArrowDownIcon}
            size={15}
            className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
          />
        </Button>
      }
      expanded={
        open ? (
          <div id={panelId} className={css.stack}>
            <div className={css.apkQrPanel}>
              <span className={css.apkQrFrame}>
                <QrCode
                  value={MOBILE_APP_QR_URL}
                  label={t("connectDevices.mobile.qrLabel")}
                  className={css.apkQr}
                />
              </span>
              <div className={css.stackSm}>
                <p className={css.notice}>{t("connectDevices.mobile.subtitle")}</p>
                <p className={css.meta}>{t("connectDevices.mobile.qrHint")}</p>
              </div>
            </div>
            <div className={css.mobileGrid}>
              <div className={css.mobileColumn} data-mobile-guide="ios">
                <div className={css.mobileColumnHeader}>
                  <span className={css.mobileColumnTitle}>
                    {t("connectDevices.mobile.iosTitle")}
                  </span>
                  <Tag tone="neutral">{t("connectDevices.mobile.iosBadge")}</Tag>
                </div>
                <p className={css.notice}>{t("connectDevices.mobile.iosDesc")}</p>
                <div className={css.actions}>
                  <a
                    className={`${settingsControlStyles.button} ${css.downloadLink}`}
                    href={IOS_TESTFLIGHT_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>{t("connectDevices.mobile.iosDownload")}</span>
                    <UiIcon icon={LinkSquareIcon} size={13} />
                  </a>
                </div>
              </div>
              <div className={css.mobileColumn} data-mobile-guide="android">
                <div className={css.mobileColumnHeader}>
                  <span className={css.mobileColumnTitle}>
                    {t("connectDevices.mobile.androidTitle")}
                  </span>
                  <Tag tone="neutral">{t("connectDevices.mobile.androidBadge")}</Tag>
                </div>
                <p className={css.notice}>{t("connectDevices.mobile.androidDesc")}</p>
                <div className={css.actions}>
                  <a
                    className={`${settingsControlStyles.button} ${css.downloadLink}`}
                    href={ANDROID_APK_DOWNLOAD_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <UiIcon icon={DownloadMinimalisticIcon} size={14} />
                    <span>{t("connectDevices.mobile.androidDownload")}</span>
                    <UiIcon icon={LinkSquareIcon} size={13} />
                  </a>
                </div>
              </div>
            </div>
          </div>
        ) : undefined
      }
    />
  );
}
