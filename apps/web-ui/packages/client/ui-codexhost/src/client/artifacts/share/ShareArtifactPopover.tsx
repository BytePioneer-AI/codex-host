/** Dual-channel online share popover anchored via useAnchoredPosition + MenuSurface + usePresenceExit. */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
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
  Input,
  MenuSurface,
  RiskConfirmation,
  SelectField,
  Skeleton,
  SlidingTabs,
  Tag,
  UiIcon,
  observeComposition,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePresenceExit,
  writeClipboard,
  type SelectFieldOption,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore } from "../artifacts-store.ts";
import { formatArtifactBytes } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import type { ViewerLayoutTier } from "../viewer/ArtifactViewerBar.tsx";
import { NEW_SUBDOMAIN_OPTION_VALUE } from "./share-custom-address.ts";
import { useArtifactShare } from "./use-artifact-share.ts";
import css from "./ShareArtifactPopover.module.css";

export const ARTIFACT_SHARE_SETTINGS_SECTION_ID = "codexhost-artifact-sharing";
const ACCOUNT_SETTINGS_SECTION_ID = "codexhost-account-sync";
const POPOVER_EXIT_MS = 140;

export interface ShareArtifactPopoverProps {
  readonly open: boolean;
  readonly anchorEl: HTMLElement | null;
  readonly layoutTier: ViewerLayoutTier;
  readonly artifactId: string;
  readonly artifactTitle?: string | undefined;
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
  artifactTitle,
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
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const [revokeConfirmOpen, setRevokeConfirmOpen] = useState(false);
  const [revokeAck, setRevokeAck] = useState(false);

  const isDesktopOpen = open && layoutTier !== "narrow";
  const desktopPresence = usePresenceExit(isDesktopOpen, POPOVER_EXIT_MS);
  const position = useAnchoredPosition({
    open: desktopPresence.mounted,
    anchorRef,
    panelRef,
    side: "bottom",
    align: "end",
    gap: 8,
    margin: 12,
  });

  useEffect(() => {
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      compositionRef.current = null;
    };
  }, []);

  useEffect(() => {
    setRevokeConfirmOpen(false);
    setRevokeAck(false);
  }, [artifactId, hostId]);

  const share = useArtifactShare({
    open,
    artifactId,
    artifactTitle,
    headVersion,
    hostId,
    onNotify,
    t,
  });

  useDismissOnOutsidePointer(
    anchorRef,
    isDesktopOpen && !revokeConfirmOpen,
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

  const providerOptions = useMemo<readonly SlidingTabOption<ArtifactShareProvider>[]>(
    () => [
      { value: "official", label: t("share.providerOfficial") },
      { value: "cloudflare_byo", label: t("share.providerCloudflare") },
    ],
    [t],
  );

  const accessOptions = useMemo<readonly SlidingTabOption<ArtifactShareAccessMode>[]>(
    () => [
      { value: "public", label: t("share.accessPublic") },
      { value: "code", label: t("share.accessCode") },
    ],
    [t],
  );

  const ttlOptions = useMemo<readonly SlidingTabOption<"7" | "30">[]>(
    () =>
      ARTIFACT_SHARE_TTL_OPTIONS.map((days) => ({
        value: days === 7 ? "7" : "30",
        label: t("share.ttlDays", { days }),
      })),
    [t],
  );

  const subdomainSelectOptions = useMemo<readonly SelectFieldOption<string>[]>(() => {
    const baseDomain = share.customAddress.baseDomain;
    const options: SelectFieldOption<string>[] = share.claimedSubdomains.map((sub) => ({
      value: sub,
      label: `${sub}.${baseDomain}`,
    }));
    if (share.customAddress.canClaimMore) {
      options.push({
        value: NEW_SUBDOMAIN_OPTION_VALUE,
        label: t("share.customSubdomainNewOption"),
      });
    }
    return options;
  }, [
    share.claimedSubdomains,
    share.customAddress.baseDomain,
    share.customAddress.canClaimMore,
    t,
  ]);

  const subdomainInlineError = useMemo(() => {
    if (!share.customAddress.usingNewSubdomain || share.newSubdomainInput.trim().length === 0) {
      return null;
    }
    if (share.customAddress.subdomainIssue === "reserved") {
      return t("share.customSubdomainReserved");
    }
    if (share.customAddress.subdomainIssue === "invalid") {
      return t("share.customSubdomainInvalid");
    }
    return null;
  }, [
    share.customAddress.subdomainIssue,
    share.customAddress.usingNewSubdomain,
    share.newSubdomainInput,
    t,
  ]);

  const pathInlineError =
    share.customAddress.pathIssue !== null ? t("share.customPathInvalid") : null;

  const showSubdomainSelect =
    share.claimedSubdomains.length > 1 ||
    (share.claimedSubdomains.length === 1 && share.customAddress.canClaimMore);

  const canPublishOfficial =
    share.customAddress.canPublish &&
    (share.accessMode !== "code" || share.normalizedAccessCode !== null);

  const canApplyPostPublishCode =
    share.activeShare !== null &&
    share.provider === "official" &&
    share.postPublishAccessMode === "code" &&
    share.normalizedAccessCode !== null &&
    (share.activeShare.accessMode !== "code" ||
      share.oneTimeCode === null ||
      share.normalizedAccessCode !== share.oneTimeCode);

  const isInitialLoading = share.loading && share.status === null;

  const handleCustomInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter") return;
    if (compositionRef.current?.guards(event.nativeEvent) || event.nativeEvent.isComposing) return;
    if (share.busy || isInitialLoading || !canPublishOfficial) return;
    event.preventDefault();
    void share.handlePublish();
  };

  const handlePostPublishCodeKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter") return;
    if (compositionRef.current?.guards(event.nativeEvent) || event.nativeEvent.isComposing) return;
    if (share.busy || !canApplyPostPublishCode) return;
    event.preventDefault();
    void share.handleUpdateAccess("code");
  };

  const copyValue = (text: string, label: string): void => {
    void writeClipboard(text).then(
      () => onNotify(label, "success"),
      () => onNotify(t("toast.exportFailed")),
    );
  };

  const openShareSettings = (): void => {
    onClose();
    artifactsStore.openSettingsSection(ARTIFACT_SHARE_SETTINGS_SECTION_ID);
  };

  const content = (
    <div className={css.section} data-artifact-share-panel="">
      <div className={css.headerRow}>
        <h3 className={css.title}>{t("share.title")}</h3>
        <Tag tone="quiet">{t("version.label", { version: headVersion })}</Tag>
      </div>

      <SlidingTabs
        variant="tray"
        size="sm"
        fullWidth
        aria-label={t("share.providerAria")}
        value={share.provider}
        options={providerOptions}
        onChange={share.selectProvider}
      />

      {isInitialLoading ? (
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
            onClick={openShareSettings}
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

          {share.provider === "official" && (
            <div className={css.fieldRow} data-artifact-share-post-access="">
              <span className={css.fieldLabel}>{t("share.accessModeLabel")}</span>
              <SlidingTabs
                variant="tray"
                size="sm"
                fullWidth
                aria-label={t("share.accessModeLabel")}
                value={share.postPublishAccessMode}
                options={accessOptions}
                onChange={share.selectPostPublishAccessMode}
              />
              {share.postPublishAccessMode === "code" && (
                <>
                  <div className={css.codeInputRow}>
                    <span className={css.codePrefix}>{t("share.accessCodeLabel")}</span>
                    <Input
                      className={css.codeInput}
                      value={share.accessCodeInput}
                      placeholder={t("share.accessCodePlaceholder")}
                      disabled={share.busy}
                      invalid={share.accessCodeError !== null}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      maxLength={32}
                      aria-label={t("share.accessCodeLabel")}
                      onChange={(event) => share.setAccessCodeInput(event.target.value)}
                      onKeyDown={handlePostPublishCodeKeyDown}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={share.busy}
                      aria-label={t("share.regenerateAccessCode")}
                      icon={<UiIcon icon={RefreshIcon} size={13} />}
                      onClick={share.regenerateAccessCode}
                    />
                  </div>
                  {share.accessCodeError !== null ? (
                    <p className={css.errorText} role="alert">
                      {share.accessCodeError}
                    </p>
                  ) : (
                    <p className={css.helperText}>{t("share.accessCodeHint")}</p>
                  )}
                  <Button
                    variant="tinted"
                    size="sm"
                    className={css.fullButton}
                    disabled={share.busy || !canApplyPostPublishCode}
                    onClick={() => void share.handleUpdateAccess("code")}
                  >
                    {share.busy ? t("share.updatingAccess") : t("share.applyAccessCode")}
                  </Button>
                </>
              )}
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
              <div className={css.customAddressBox} data-artifact-share-custom-address="">
                <div className={css.fieldRow}>
                  <span className={css.fieldLabel}>{t("share.customSubdomainLabel")}</span>

                  {showSubdomainSelect && (
                    <SelectField
                      size="sm"
                      portal={false}
                      value={share.selectedSubdomain}
                      options={subdomainSelectOptions}
                      ariaLabel={t("share.customSubdomainLabel")}
                      disabled={share.busy}
                      onChange={share.setSelectedSubdomain}
                    />
                  )}

                  {!showSubdomainSelect && share.claimedSubdomains.length === 1 && (
                    <div className={css.staticHostBox}>
                      <span
                        className={css.staticHostText}
                        title={`${share.claimedSubdomains[0]}.${share.customAddress.baseDomain}`}
                      >
                        {share.claimedSubdomains[0]}.{share.customAddress.baseDomain}
                      </span>
                    </div>
                  )}

                  {share.customAddress.usingNewSubdomain && (
                    <>
                      <div className={css.affixRow}>
                        <Input
                          className={css.affixInput}
                          value={share.newSubdomainInput}
                          placeholder={t("share.customSubdomainPlaceholder")}
                          disabled={share.busy}
                          invalid={subdomainInlineError !== null}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          aria-label={t("share.customSubdomainLabel")}
                          onChange={(event) => share.setNewSubdomainInput(event.target.value)}
                          onKeyDown={handleCustomInputKeyDown}
                        />
                        <span className={css.affixText}>.{share.customAddress.baseDomain}</span>
                      </div>
                      {share.claimedSubdomains.length === 0 && subdomainInlineError === null && (
                        <p className={css.helperText}>{t("share.customSubdomainFirstClaimHint")}</p>
                      )}
                    </>
                  )}

                  {subdomainInlineError !== null && (
                    <p className={css.errorText} role="alert">
                      {subdomainInlineError}
                    </p>
                  )}
                </div>

                <div className={css.fieldRow}>
                  <span className={css.fieldLabel}>{t("share.customPathLabel")}</span>
                  <div className={css.affixRow}>
                    <span className={css.affixPrefix} aria-hidden="true">
                      /
                    </span>
                    <Input
                      className={css.affixInput}
                      value={share.customPathInput}
                      placeholder={t("share.customPathPlaceholder")}
                      disabled={share.busy}
                      invalid={pathInlineError !== null}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-label={t("share.customPathLabel")}
                      onChange={(event) => share.setCustomPathInput(event.target.value)}
                      onKeyDown={handleCustomInputKeyDown}
                    />
                  </div>
                  {pathInlineError !== null && (
                    <p className={css.errorText} role="alert">
                      {pathInlineError}
                    </p>
                  )}
                </div>

                <div className={css.previewBox} data-artifact-share-url-preview="">
                  {share.customAddress.previewUrl !== null && pathInlineError === null ? (
                    <span className={css.previewUrl} title={share.customAddress.previewUrl}>
                      {share.customAddress.previewUrl}
                    </span>
                  ) : (
                    <span className={css.previewPlaceholder}>
                      {`https://${share.customAddress.effectiveSubdomain ?? "<subdomain>"}.${share.customAddress.baseDomain}/${
                        share.customAddress.effectivePath
                          ? `${share.customAddress.effectivePath}/`
                          : ""
                      }`}
                    </span>
                  )}
                </div>
              </div>

              <div className={css.fieldRow}>
                <span className={css.fieldLabel}>{t("share.accessModeLabel")}</span>
                <SlidingTabs
                  variant="tray"
                  size="sm"
                  fullWidth
                  aria-label={t("share.accessModeLabel")}
                  value={share.accessMode}
                  options={accessOptions}
                  onChange={share.setAccessMode}
                />
                {share.accessMode === "code" && (
                  <>
                    <div className={css.codeInputRow} data-artifact-share-access-code-input="">
                      <span className={css.codePrefix}>{t("share.accessCodeLabel")}</span>
                      <Input
                        className={css.codeInput}
                        value={share.accessCodeInput}
                        placeholder={t("share.accessCodePlaceholder")}
                        disabled={share.busy}
                        invalid={share.accessCodeError !== null}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        maxLength={32}
                        aria-label={t("share.accessCodeLabel")}
                        onChange={(event) => share.setAccessCodeInput(event.target.value)}
                        onKeyDown={handleCustomInputKeyDown}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={share.busy}
                        aria-label={t("share.regenerateAccessCode")}
                        icon={<UiIcon icon={RefreshIcon} size={13} />}
                        onClick={share.regenerateAccessCode}
                      />
                    </div>
                    {share.accessCodeError !== null ? (
                      <p className={css.errorText} role="alert">
                        {share.accessCodeError}
                      </p>
                    ) : (
                      <p className={css.helperText}>{t("share.accessCodeHint")}</p>
                    )}
                  </>
                )}
              </div>
              <div className={css.fieldRow}>
                <span className={css.fieldLabel}>{t("share.ttlLabel")}</span>
                <SlidingTabs
                  variant="tray"
                  size="sm"
                  fullWidth
                  aria-label={t("share.ttlLabel")}
                  value={share.ttlDays === 7 ? "7" : "30"}
                  options={ttlOptions}
                  onChange={(val) => share.setTtlDays(val === "7" ? 7 : 30)}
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
            disabled={
              share.busy ||
              isInitialLoading ||
              (share.provider === "official" && !canPublishOfficial)
            }
            icon={<UiIcon icon={Share01Icon} size={14} />}
            onClick={() => void share.handlePublish()}
          >
            {share.busy ? t("share.publishing") : t("share.publishLink")}
          </Button>

          {share.provider === "official" && (
            <Button
              variant="ghost"
              size="sm"
              className={css.manageLink}
              icon={<UiIcon icon={Settings02Icon} size={13} />}
              onClick={openShareSettings}
            >
              {t("share.manageSubdomains")}
            </Button>
          )}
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

  const popoverStyle: CSSProperties =
    position !== null ? position : { visibility: "hidden", left: 0, top: 0 };

  return (
    <>
      {layoutTier === "narrow" && (
        <BottomSheet
          open={open}
          title={t("share.title")}
          onClose={onClose}
          dataSheet="artifact-share"
        >
          <div className={css.sheetBody}>{content}</div>
        </BottomSheet>
      )}

      {desktopPresence.mounted &&
        createPortal(
          <MenuSurface
            ref={panelRef}
            material="solid"
            animateSide="bottom"
            animateAlign="end"
            leaving={desktopPresence.leaving}
            className={css.popover}
            style={popoverStyle}
          >
            {content}
          </MenuSurface>,
          document.body,
        )}

      {confirmDialog}
    </>
  );
}
