/** Collapsible Android APK and iOS Safari Home Screen guidance for mobile access. */
import { useId, useState, type ReactNode } from "react";
import { ChevronDown, Download, ExternalLink, Smartphone } from "lucide-react";
import { Button, DisclosureRow } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { QrCode } from "./QrCode.tsx";
import css from "./ConnectDevicesSection.module.css";

export const ANDROID_APK_RELEASES_URL = "https://chost.dev/download#mobile";

export function MobileGuideCard({ t }: { t: PropsLocale<"codexhostImport">["t"] }): ReactNode {
  const [open, setOpen] = useState(false);
  const [apkQrOpen, setApkQrOpen] = useState(false);
  const apkQrId = useId();

  return (
    <section className={css.disclosureCard} aria-label={t("connectDevices.mobile.title")}>
      <DisclosureRow
        icon={<Smartphone size={15} strokeWidth={1.7} />}
        title={t("connectDevices.mobile.title")}
        open={open}
        expandable
        expandOnRowClick
        onToggle={() => setOpen((prev) => !prev)}
        rowClassName={css.disclosureHeader}
        contentClassName={css.disclosureHeaderContent}
        contentLayoutClassName={css.disclosureHeaderLayout}
        titleClassName={css.disclosureTitle}
        collapsedContent={
          <span className={css.disclosureHint}>{t("connectDevices.mobile.collapsedHint")}</span>
        }
      >
        <div className={css.mobilePanelBody}>
          <p className={css.meta}>{t("connectDevices.mobile.subtitle")}</p>
          <div className={css.mobileGrid}>
            <div className={css.mobileCard} data-mobile-guide="android">
              <div className={css.mobileCardHeader}>
                <span className={css.mobileCardTitle}>
                  {t("connectDevices.mobile.androidTitle")}
                </span>
                <span className={css.badge}>{t("connectDevices.mobile.androidBadge")}</span>
              </div>
              <p className={css.notice}>{t("connectDevices.mobile.androidDesc")}</p>
              <div className={css.mobileActions}>
                <a
                  className={css.downloadLink}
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
                    className={apkQrOpen ? css.chevronOpen : css.chevron}
                  />
                </Button>
              </div>
              <div
                id={apkQrId}
                className={css.apkQrCollapse}
                data-open={apkQrOpen ? "true" : "false"}
                aria-hidden={!apkQrOpen}
                inert={!apkQrOpen || undefined}
              >
                <div className={css.apkQrCollapseInner}>
                  <div className={css.apkQrPanel}>
                    <span className={css.apkQrFrame}>
                      <QrCode
                        value={ANDROID_APK_RELEASES_URL}
                        label={t("connectDevices.mobile.androidQrLabel")}
                        className={css.apkQr}
                      />
                    </span>
                    <p className={css.meta}>{t("connectDevices.mobile.androidQrHint")}</p>
                  </div>
                </div>
              </div>
            </div>
            <div className={css.mobileCard} data-mobile-guide="ios">
              <div className={css.mobileCardHeader}>
                <span className={css.mobileCardTitle}>{t("connectDevices.mobile.iosTitle")}</span>
                <span className={css.badge}>{t("connectDevices.mobile.iosBadge")}</span>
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
      </DisclosureRow>
    </section>
  );
}
