/** Collapsible Android APK and iOS Safari Home Screen guidance for mobile access. */
import { useId, useState, type ReactNode } from "react";
import { ChevronDown, Download, ExternalLink } from "lucide-react";
import {
  Button,
  SettingsRow,
  Tag,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { QrCode } from "./QrCode.tsx";
import css from "./ConnectDevicesSection.module.css";

export const ANDROID_APK_RELEASES_URL = "https://chost.dev/download#mobile";

export function MobileGuideCard({ t }: { t: PropsLocale<"codexhostImport">["t"] }): ReactNode {
  const [open, setOpen] = useState(false);
  const [apkQrOpen, setApkQrOpen] = useState(false);
  const apkQrId = useId();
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
          <ChevronDown
            size={15}
            strokeWidth={1.7}
            className={open ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron}
          />
        </Button>
      }
      expanded={
        open ? (
          <div id={panelId} className={css.stack}>
            <p className={css.meta}>{t("connectDevices.mobile.subtitle")}</p>
            <div className={css.mobileGrid}>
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
                    href={ANDROID_APK_RELEASES_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Download size={14} strokeWidth={1.7} />
                    <span>{t("connectDevices.mobile.androidDownload")}</span>
                    <ExternalLink size={13} strokeWidth={1.7} />
                  </a>
                  <Button
                    variant="outline"
                    className={css.inlineAction}
                    aria-expanded={apkQrOpen}
                    aria-controls={apkQrId}
                    onClick={() => setApkQrOpen((shown) => !shown)}
                  >
                    <span>
                      {t(
                        apkQrOpen
                          ? "connectDevices.mobile.hideDownloadQr"
                          : "connectDevices.mobile.showDownloadQr",
                      )}
                    </span>
                    <ChevronDown
                      size={14}
                      strokeWidth={1.7}
                      className={
                        apkQrOpen
                          ? settingsControlStyles.chevronOpen
                          : settingsControlStyles.chevron
                      }
                    />
                  </Button>
                </div>
                {apkQrOpen && (
                  <div id={apkQrId} className={css.apkQrPanel}>
                    <span className={css.apkQrFrame}>
                      <QrCode
                        value={ANDROID_APK_RELEASES_URL}
                        label={t("connectDevices.mobile.androidQrLabel")}
                        className={css.apkQr}
                      />
                    </span>
                    <p className={css.meta}>{t("connectDevices.mobile.androidQrHint")}</p>
                  </div>
                )}
              </div>
              <div className={css.mobileColumn} data-mobile-guide="ios">
                <div className={css.mobileColumnHeader}>
                  <span className={css.mobileColumnTitle}>
                    {t("connectDevices.mobile.iosTitle")}
                  </span>
                  <Tag tone="neutral">{t("connectDevices.mobile.iosBadge")}</Tag>
                </div>
                <p className={css.notice}>{t("connectDevices.mobile.iosDesc")}</p>
                <ol className={css.mobileSteps}>
                  <li>{t("connectDevices.mobile.iosStep1")}</li>
                  <li>{t("connectDevices.mobile.iosStep2")}</li>
                  <li>{t("connectDevices.mobile.iosStep3")}</li>
                </ol>
              </div>
            </div>
          </div>
        ) : undefined
      }
    />
  );
}
