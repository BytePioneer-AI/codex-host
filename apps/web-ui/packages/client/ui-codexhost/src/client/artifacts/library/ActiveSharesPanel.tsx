/** Lists active online share links (including those for trashed/purged artifacts) with one-click revoke. */
import { useState, type ReactNode } from "react";
import { LinkSquareIcon, ShareIcon, TrashBinTrashIcon } from "@solar-icons/react/linear";
import type { ArtifactShareRecord } from "@codexhost/shared-contracts/artifacts";
import { Button, Tag, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ActiveSharesPanel.module.css";

export interface ActiveSharesPanelProps {
  readonly shares: readonly ArtifactShareRecord[];
  readonly onRevoke: (share: ArtifactShareRecord) => Promise<void>;
  readonly t: ArtifactsTranslate;
}

export function ActiveSharesPanel({ shares, onRevoke, t }: ActiveSharesPanelProps): ReactNode {
  const [busyRef, setBusyRef] = useState<string | null>(null);

  if (shares.length === 0) return null;

  return (
    <section
      className={css.card}
      aria-label={t("share.activeLinksTitle")}
      data-artifact-active-shares=""
    >
      <div className={css.header}>
        <div className={css.titleRow}>
          <UiIcon icon={ShareIcon} size={14} />
          <span>{t("share.activeLinksTitle")}</span>
          <Tag tone="quiet">{String(shares.length)}</Tag>
        </div>
      </div>

      <div className={css.list}>
        {shares.map((share) => {
          const key = `${share.provider}:${share.remoteRef}`;
          const isBusy = busyRef === key;
          return (
            <div key={key} className={css.row} data-artifact-share-row={share.remoteRef}>
              <div className={css.info}>
                <div className={css.rowTop}>
                  <span className={css.name} title={share.titleSnapshot}>
                    {share.titleSnapshot}
                  </span>
                  <Tag tone="neutral">
                    {share.provider === "official"
                      ? t("share.providerOfficial")
                      : t("share.providerCloudflare")}
                  </Tag>
                  {share.localArtifactDeleted === true && (
                    <Tag tone="warning">{t("share.localDeletedTag")}</Tag>
                  )}
                </div>
                <span className={css.url} title={share.shareUrl}>
                  {share.shareUrl}
                </span>
              </div>

              <div className={css.actions}>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("share.openLink")}
                  icon={<UiIcon icon={LinkSquareIcon} size={13} />}
                  onClick={() => window.open(share.shareUrl, "_blank", "noopener,noreferrer")}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isBusy}
                  icon={<UiIcon icon={TrashBinTrashIcon} size={13} />}
                  onClick={() => {
                    setBusyRef(key);
                    void onRevoke(share).finally(() => setBusyRef(null));
                  }}
                >
                  {t("share.revokeShort")}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
