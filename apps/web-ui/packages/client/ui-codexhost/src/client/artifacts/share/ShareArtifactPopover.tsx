/** Dual-channel online share popover (320px on desktop, BottomSheet on narrow viewports). */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Copy01Icon,
  Delete02Icon,
  LinkSquare02Icon,
  RefreshIcon,
  Settings02Icon,
  Share01Icon,
} from "@hugeicons/core-free-icons";
import {
  ARTIFACT_SHARE_TTL_OPTIONS,
  type ArtifactShareAccessMode,
  type ArtifactShareProvider,
} from "@codexhost/shared-contracts/artifacts";
import {
  BottomSheet,
  Button,
  MenuSurface,
  RiskConfirmation,
  SegmentedControl,
  SelectField,
  Skeleton,
  Tag,
  UiIcon,
  useDismissOnOutsidePointer,
  writeClipboard,
  type SegmentedControlOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore } from "../artifacts-store.ts";
import { formatArtifactBytes } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import type { ViewerLayoutTier } from "../viewer/ArtifactViewerBar.tsx";
import { useArtifactShare } from "./use-artifact-share.ts";
import css from "./ShareArtifactPopover.module.css";

export const ARTIFACT_SHARE_SETTINGS_SECTION_ID = "codexhost-artifact-sharing";
const ACCOUNT_SETTINGS_SECTION_ID = "codexhost-account-sync";

export interface ShareArtifactPopoverProps {
  readonly open: boolean;
  readonly anchorEl: HTMLElement | null;
  readonly layoutTier: ViewerLayoutTier;
  readonly artifactId: string;
  readonly headVersion: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly hostId?: string | undefined;
  readonly onClose: () => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function ShareArtifactPopover({
  open,
  anchorEl,
  layoutTier,
  artifactId,
  headVersion,
  fileCount,
  totalBytes,
  hostId,
  onClose,
  onNotify,
  t,
}: ShareArtifactPopoverProps): ReactNode {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLElement | null>(anchorEl);
  anchorRef.current = anchorEl;
  const [revokeConfirmOpen, setRevokeConfirmOpen] = useState(false);
  const [revokeAck, setRevokeAck] = useState(false);

  const share = useArtifactShare({ open, artifactId, headVersion, hostId, onNotify, t });

  useDismissOnOutsidePointer(
    anchorRef,
    open && layoutTier !== "narrow" && !revokeConfirmOpen,
    (next) => {
      if (!next) onClose();
    },
    panelRef,
  );

  useEffect(() => {
    if (!open || revokeConfirmOpen) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open, revokeConfirmOpen]);

  const providerOptions = useMemo<readonly SegmentedControlOption<ArtifactShareProvider>[]>(
    () => [
      { value: "official", label: t("share.providerOfficial") },
      { value: "cloudflare_byo", label: t("share.providerCloudflare") },
    ],
    [t],
  );

  const accessOptions = useMemo<readonly SegmentedControlOption<ArtifactShareAccessMode>[]>(
    () => [
      { value: "public", label: t("share.accessPublic") },
      { value: "code", label: t("share.accessCode") },
    ],
    [t],
  );

  const ttlOptions = useMemo(
    () =>
      ARTIFACT_SHARE_TTL_OPTIONS.map((days) => ({
        value: String(days),
        label: t("share.ttlDays", { days }),
      })),
    [t],
  );

  const copyValue = (text: string, label: string): void => {
    void writeClipboard(text).then(
      () => onNotify(label, "success"),
      () => onNotify(t("toast.exportFailed")),
    );
  };

  const content = (
    <div className={css.section} data-artifact-share-panel="">
      <div className={css.headerRow}>
        <h3 className={css.title}>{t("share.title")}</h3>
        <Tag tone="quiet">{t("version.label", { version: headVersion })}</Tag>
      </div>

      <SegmentedControl
        id="artifact-share-provider"
        label={t("share.providerAria")}
        value={share.provider}
        options={providerOptions}
        onChange={share.selectProvider}
      />

      {share.loading && share.status === null ? (
        <Skeleton height={110} />
      ) : share.provider === "official" &&
        share.status !== null &&
        !share.status.officialLoggedIn ? (
        <div className={css.section}>
          <p className={css.metaText}>{t("share.officialLoginRequired")}</p>
          <Button
            variant="tinted"
            size="sm"
            className={css.fullButton}
            icon={<UiIcon icon={Settings02Icon} size={14} />}
            onClick={() => {
              onClose();
              artifactsStore.openSettingsSection(ACCOUNT_SETTINGS_SECTION_ID);
            }}
          >
            {t("share.goToLogin")}
          </Button>
        </div>
      ) : share.provider === "cloudflare_byo" &&
        share.status !== null &&
        !share.status.cloudflareConfigured ? (
        <div className={css.section}>
          <p className={css.metaText}>{t("share.cloudflareSetupHint")}</p>
          <Button
            variant="tinted"
            size="sm"
            className={css.fullButton}
            icon={<UiIcon icon={Settings02Icon} size={14} />}
            onClick={() => {
              onClose();
              artifactsStore.openSettingsSection(ARTIFACT_SHARE_SETTINGS_SECTION_ID);
            }}
          >
            {t("share.goToCloudflareSettings")}
          </Button>
        </div>
      ) : share.activeShare !== null ? (
        <div className={css.section}>
          <div className={css.urlBox}>
            <span className={css.urlText} title={share.activeShare.shareUrl}>
              {share.activeShare.shareUrl}
            </span>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t("share.copyLink")}
              icon={<UiIcon icon={Copy01Icon} size={13} />}
              onClick={() => copyValue(share.activeShare!.shareUrl, t("share.copiedLink"))}
            />
            <Button
              variant="ghost"
              size="sm"
              aria-label={t("share.openLink")}
              icon={<UiIcon icon={LinkSquare02Icon} size={13} />}
              onClick={() =>
                window.open(share.activeShare!.shareUrl, "_blank", "noopener,noreferrer")
              }
            />
          </div>

          {share.oneTimeCode !== null && (
            <div className={css.codeBanner} role="status" data-artifact-share-access-code="">
              <div className={css.codeRow}>
                <span className={css.fieldLabel}>{t("share.accessCodeLabel")}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<UiIcon icon={Copy01Icon} size={13} />}
                  onClick={() => copyValue(share.oneTimeCode!, t("share.copiedCode"))}
                >
                  {t("diff.copy")}
                </Button>
              </div>
              <code className={css.codeValue}>{share.oneTimeCode}</code>
              <p className={css.metaText}>{t("share.accessCodeOnceHint")}</p>
            </div>
          )}

          <div className={css.summaryStrip}>
            <span>
              {t("share.publishedVersion", { version: share.activeShare.publishedVersion })}
            </span>
            <span>
              {share.activeShare.accessMode === "code"
                ? t("share.accessCode")
                : t("share.accessPublic")}
            </span>
          </div>

          <div className={css.actionStack}>
            {share.activeShare.publishedVersion < headVersion && (
              <Button
                variant="tinted"
                size="sm"
                className={css.fullButton}
                disabled={share.busy}
                icon={<UiIcon icon={RefreshIcon} size={13} />}
                onClick={() => void share.handleUpdate()}
              >
                {t("share.updateToVersion", { version: headVersion })}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className={css.fullButton}
              disabled={share.busy}
              icon={<UiIcon icon={Delete02Icon} size={13} />}
              onClick={() => {
                setRevokeAck(false);
                setRevokeConfirmOpen(true);
              }}
            >
              {t("share.revoke")}
            </Button>
          </div>
        </div>
      ) : (
        <div className={css.section}>
          {share.provider === "official" && (
            <>
              <div className={css.fieldRow}>
                <span className={css.fieldLabel}>{t("share.accessModeLabel")}</span>
                <SegmentedControl
                  id="artifact-share-access"
                  label={t("share.accessModeLabel")}
                  value={share.accessMode}
                  options={accessOptions}
                  onChange={share.setAccessMode}
                />
              </div>
              <div className={css.fieldRow}>
                <span className={css.fieldLabel}>{t("share.ttlLabel")}</span>
                <SelectField
                  value={String(share.ttlDays)}
                  options={ttlOptions}
                  aria-label={t("share.ttlLabel")}
                  onChange={(val) => {
                    const parsed = Number.parseInt(val, 10);
                    if (parsed === 7 || parsed === 30 || parsed === 90) share.setTtlDays(parsed);
                  }}
                />
              </div>
            </>
          )}

          {share.provider === "cloudflare_byo" &&
            share.status?.cloudflareConfig.accountIdMasked && (
              <p className={css.metaText}>
                {t("share.cloudflareAccountSummary", {
                  account: share.status.cloudflareConfig.accountIdMasked,
                })}
              </p>
            )}

          <div className={css.summaryStrip}>
            <span>{t("history.filesCount", { count: fileCount })}</span>
            <span>{formatArtifactBytes(totalBytes)}</span>
          </div>

          <Button
            variant="primary"
            size="sm"
            className={css.fullButton}
            disabled={share.busy || share.loading}
            icon={<UiIcon icon={Share01Icon} size={14} />}
            onClick={() => void share.handlePublish()}
          >
            {share.busy ? t("share.publishing") : t("share.publishLink")}
          </Button>
        </div>
      )}

      {share.error !== null && (
        <p className={css.errorText} role="alert">
          {share.error}
        </p>
      )}
    </div>
  );

  const confirmDialog = (
    <RiskConfirmation
      open={revokeConfirmOpen}
      title={t("share.revokeTitle")}
      description={t("share.revokeDescription")}
      acknowledgeLabel={t("share.revokeAcknowledge")}
      cancelLabel={t("action.cancel")}
      closeLabel={t("action.close")}
      confirmLabel={t("share.revokeConfirm")}
      acknowledged={revokeAck}
      disabled={share.busy}
      onAcknowledgedChange={setRevokeAck}
      onCancel={() => {
        setRevokeConfirmOpen(false);
        setRevokeAck(false);
      }}
      onConfirm={() => {
        void share.handleRevoke().then((ok) => {
          if (ok) {
            setRevokeConfirmOpen(false);
            setRevokeAck(false);
          }
        });
      }}
    />
  );

  if (!open) return confirmDialog;

  if (layoutTier === "narrow") {
    return (
      <>
        <BottomSheet open title={t("share.title")} onClose={onClose} dataSheet="artifact-share">
          <div className={css.sheetBody}>{content}</div>
        </BottomSheet>
        {confirmDialog}
      </>
    );
  }

  const rect = anchorEl?.getBoundingClientRect();
  const top = rect ? Math.min(window.innerHeight - 120, rect.bottom + 8) : 52;
  const right = rect ? Math.max(12, window.innerWidth - rect.right) : 16;

  return (
    <>
      {createPortal(
        <MenuSurface
          ref={panelRef}
          material="solid"
          animateSide="bottom"
          animateAlign="end"
          className={css.popover}
          style={{ top, right }}
        >
          {content}
        </MenuSurface>,
        document.body,
      )}
      {confirmDialog}
    </>
  );
}
