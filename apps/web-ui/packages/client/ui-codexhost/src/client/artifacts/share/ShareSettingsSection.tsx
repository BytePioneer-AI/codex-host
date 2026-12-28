/** Settings section for Official Hosted (*.chost.page) custom subdomains and BYO Cloudflare credentials. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  Add01Icon,
  Copy01Icon,
  Delete02Icon,
  RefreshIcon,
  Settings02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type {
  ArtifactShareOfficialProfile,
  ArtifactShareProviderConfigSummary,
} from "@codexhost/shared-contracts/artifacts";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  Input,
  RiskConfirmation,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Skeleton,
  Tag,
  Toast,
  UiIcon,
  observeComposition,
  settingsControlStyles,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  claimOfficialShareSubdomain,
  clearShareProviderConfig,
  getArtifactShareStatus,
  getOfficialShareProfile,
  getShareProviderConfig,
  releaseOfficialShareSubdomain,
  setShareProviderConfig,
} from "../artifacts-api-extra.ts";
import { formatArtifactBytes } from "../artifact-format.ts";
import { artifactsStore } from "../artifacts-store.ts";
import {
  buildOfficialSubdomainUrl,
  normalizeBaseDomain,
  validateOfficialShareSubdomainInput,
} from "./share-custom-address.ts";
import css from "./ShareSettingsSection.module.css";

const ACCOUNT_SETTINGS_SECTION_ID = "codexhost-account-sync";

export function ShareSettingsSection({ t }: PropsLocale<"codexhostArtifacts">): ReactNode {
  const [loading, setLoading] = useState(true);
  const [officialLoggedIn, setOfficialLoggedIn] = useState(false);
  const [officialEmail, setOfficialEmail] = useState<string | null>(null);
  const [officialProfile, setOfficialProfile] = useState<ArtifactShareOfficialProfile | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [claimDraft, setClaimDraft] = useState("");
  const [officialBusy, setOfficialBusy] = useState(false);
  const [officialError, setOfficialError] = useState<string | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<string | null>(null);
  const [releaseAck, setReleaseAck] = useState(false);

  const [config, setConfig] = useState<ArtifactShareProviderConfigSummary | null>(null);
  const [accountId, setAccountId] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [subdomain, setSubdomain] = useState("");
  const [saving, setSaving] = useState(false);
  const [cfError, setCfError] = useState<string | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearAck, setClearAck] = useState(false);

  const [toast, setToast] = useState<{ readonly id: number; readonly text: string } | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      compositionRef.current = null;
    };
  }, []);

  const refreshOfficialProfile = useCallback(async () => {
    setProfileError(null);
    try {
      const next = await getOfficialShareProfile();
      setOfficialProfile(next);
    } catch (err: unknown) {
      setProfileError(err instanceof Error ? err.message : t("shareSettings.officialLoadFailed"));
    }
  }, [t]);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setCfError(null);
    setProfileError(null);
    setOfficialError(null);
    try {
      const status = await getArtifactShareStatus();
      setOfficialLoggedIn(status.officialLoggedIn);
      setOfficialEmail(status.officialAccountEmail);
      setConfig(status.cloudflareConfig);
      setSubdomain(status.cloudflareConfig.subdomain ?? "");

      if (status.officialLoggedIn) {
        if (status.officialProfile != null) {
          setOfficialProfile(status.officialProfile);
        } else {
          try {
            const profile = await getOfficialShareProfile();
            setOfficialProfile(profile);
          } catch (err: unknown) {
            setOfficialProfile(null);
            setProfileError(
              err instanceof Error ? err.message : t("shareSettings.officialLoadFailed"),
            );
          }
        }
      } else {
        setOfficialProfile(null);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : t("share.loadFailed");
      setProfileError(message);
      try {
        const next = await getShareProviderConfig();
        setConfig(next);
        setSubdomain(next.subdomain ?? "");
      } catch (cfErr: unknown) {
        setCfError(cfErr instanceof Error ? cfErr.message : message);
      }
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const baseDomain = normalizeBaseDomain(officialProfile?.baseDomain);

  const claimValidation = useMemo(
    () => validateOfficialShareSubdomainInput(claimDraft, officialProfile?.subdomains),
    [claimDraft, officialProfile?.subdomains],
  );

  const claimValidationError = useMemo(() => {
    if (claimDraft.trim().length === 0) return null;
    if (claimValidation.issue === "reserved") return t("share.customSubdomainReserved");
    if (claimValidation.issue === "already_claimed")
      return t("shareSettings.subdomainAlreadyOwned");
    if (claimValidation.issue === "invalid") return t("share.customSubdomainInvalid");
    return null;
  }, [claimDraft, claimValidation.issue, t]);

  const handleClaimSubdomain = useCallback(async () => {
    if (officialBusy || claimValidation.normalized === null || claimValidation.issue !== null) {
      return;
    }
    const target = claimValidation.normalized;
    setOfficialBusy(true);
    setOfficialError(null);
    try {
      const updated = await claimOfficialShareSubdomain(target);
      if (updated !== null) {
        setOfficialProfile(updated);
      } else {
        await refreshOfficialProfile();
      }
      setClaimDraft("");
      setToast({
        id: Date.now(),
        text: t("shareSettings.claimedToast", { host: `${target}.${baseDomain}` }),
      });
    } catch (err: unknown) {
      setOfficialError(err instanceof Error ? err.message : t("shareSettings.claimFailed"));
    } finally {
      setOfficialBusy(false);
    }
  }, [
    baseDomain,
    claimValidation.issue,
    claimValidation.normalized,
    officialBusy,
    refreshOfficialProfile,
    t,
  ]);

  const handleClaimKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter") return;
    if (compositionRef.current?.guards(event.nativeEvent) || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void handleClaimSubdomain();
  };

  const handleReleaseSubdomain = async (): Promise<void> => {
    if (officialBusy || releaseTarget === null) return;
    const target = releaseTarget;
    setOfficialBusy(true);
    setOfficialError(null);
    try {
      const updated = await releaseOfficialShareSubdomain(target);
      if (updated !== null) {
        setOfficialProfile(updated);
      } else {
        await refreshOfficialProfile();
      }
      setReleaseTarget(null);
      setReleaseAck(false);
      setToast({
        id: Date.now(),
        text: t("shareSettings.releasedToast", { host: `${target}.${baseDomain}` }),
      });
    } catch (err: unknown) {
      setReleaseTarget(null);
      setReleaseAck(false);
      setOfficialError(err instanceof Error ? err.message : t("shareSettings.releaseFailed"));
    } finally {
      setOfficialBusy(false);
    }
  };

  const handleCopySubdomain = (sub: string): void => {
    const url = buildOfficialSubdomainUrl(sub, baseDomain);
    void writeClipboard(url).then(
      () => setToast({ id: Date.now(), text: t("shareSettings.copiedSubdomainToast") }),
      () => setOfficialError(t("toast.exportFailed")),
    );
  };

  const handleSaveCloudflare = async (): Promise<void> => {
    if (saving || accountId.trim().length === 0 || apiToken.trim().length === 0) return;
    setSaving(true);
    setCfError(null);
    try {
      const saved = await setShareProviderConfig({
        accountId,
        apiToken,
        subdomain,
      });
      setConfig(saved);
      // Never retain plaintext secret in client state after saving.
      setAccountId("");
      setApiToken("");
      setSubdomain(saved.subdomain ?? "");
      setToast({ id: Date.now(), text: t("shareSettings.savedToast") });
    } catch (err: unknown) {
      setCfError(err instanceof Error ? err.message : t("shareSettings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleClearCloudflare = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setCfError(null);
    try {
      const cleared = await clearShareProviderConfig();
      setConfig(cleared);
      setAccountId("");
      setApiToken("");
      setSubdomain("");
      setClearConfirmOpen(false);
      setClearAck(false);
      setToast({ id: Date.now(), text: t("shareSettings.clearedToast") });
    } catch (err: unknown) {
      setCfError(err instanceof Error ? err.message : t("shareSettings.clearFailed"));
    } finally {
      setSaving(false);
    }
  };

  const canClaimMore =
    officialProfile !== null && officialProfile.subdomains.length < officialProfile.maxSubdomains;

  return (
    <SettingsPage
      title={t("shareSettings.pageTitle")}
      description={t("shareSettings.pageDescription")}
      width="default"
    >
      <div className={css.stack} data-artifact-share-settings="">
        {loading ? (
          <>
            <SettingsGroup aria-label={t("shareSettings.officialGroup", { domain: baseDomain })}>
              <div className={css.formGrid}>
                <Skeleton height={44} />
                <Skeleton height={44} />
              </div>
            </SettingsGroup>
            <SettingsGroup aria-label={t("shareSettings.cloudflareGroup")}>
              <div className={css.formGrid}>
                <Skeleton height={44} />
                <Skeleton height={44} />
              </div>
            </SettingsGroup>
          </>
        ) : (
          <>
            <SettingsGroup
              title={t("shareSettings.officialGroup", { domain: baseDomain })}
              description={t("shareSettings.officialGroupDesc")}
            >
              {!officialLoggedIn ? (
                <SettingsRow
                  title={t("shareSettings.officialSignedOutTitle")}
                  description={t("shareSettings.officialSignedOutDesc")}
                  control={
                    <Button
                      variant="tinted"
                      size="sm"
                      className={settingsControlStyles.tintedAction}
                      icon={<UiIcon icon={Settings02Icon} size={14} />}
                      onClick={() =>
                        artifactsStore.openSettingsSection(ACCOUNT_SETTINGS_SECTION_ID)
                      }
                    >
                      {t("shareSettings.goToAccountLogin")}
                    </Button>
                  }
                />
              ) : (
                <>
                  <SettingsRow
                    title={officialEmail ?? t("shareSettings.officialAccountFallback")}
                    titleAccessory={<Tag tone="success">{t("shareSettings.officialSignedIn")}</Tag>}
                    description={
                      officialProfile !== null ? (
                        <span className={css.quotaText}>
                          {t("shareSettings.officialQuotaSummary", {
                            active: officialProfile.activeShares,
                            maxShares: officialProfile.maxShares,
                            used: formatArtifactBytes(officialProfile.usedBytes),
                            quota: formatArtifactBytes(officialProfile.quotaBytes),
                          })}
                        </span>
                      ) : (
                        (profileError ?? t("shareSettings.officialProfileUnavailable"))
                      )
                    }
                    descriptionTone={
                      officialProfile === null && profileError !== null ? "error" : "default"
                    }
                    descriptionRole={
                      officialProfile === null && profileError !== null ? "alert" : undefined
                    }
                    control={
                      officialProfile === null ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={officialBusy}
                          icon={<UiIcon icon={RefreshIcon} size={14} />}
                          onClick={() => void refreshOfficialProfile()}
                        >
                          {t("action.refresh")}
                        </Button>
                      ) : undefined
                    }
                  />

                  {officialProfile !== null && (
                    <SettingsRow
                      layout="vertical"
                      title={t("shareSettings.subdomainsTitle")}
                      titleAccessory={
                        <Tag tone="quiet" className={css.countTag}>
                          {t("shareSettings.subdomainsCount", {
                            count: officialProfile.subdomains.length,
                            max: officialProfile.maxSubdomains,
                          })}
                        </Tag>
                      }
                      description={t("shareSettings.subdomainsDesc", { domain: baseDomain })}
                      expanded={
                        canClaimMore ? (
                          <div className={css.claimForm} data-artifact-subdomain-claim="">
                            <label
                              className={css.label}
                              htmlFor="artifact-official-subdomain-claim"
                            >
                              {t("shareSettings.claimLabel")}
                            </label>
                            <div className={css.claimRow}>
                              <div className={css.domainInputGroup}>
                                <Input
                                  id="artifact-official-subdomain-claim"
                                  className={css.domainInput}
                                  value={claimDraft}
                                  placeholder={t("shareSettings.claimPlaceholder")}
                                  disabled={officialBusy}
                                  invalid={claimValidationError !== null}
                                  autoCapitalize="none"
                                  autoCorrect="off"
                                  spellCheck={false}
                                  onChange={(event) => {
                                    setClaimDraft(event.target.value);
                                    if (officialError !== null) setOfficialError(null);
                                  }}
                                  onKeyDown={handleClaimKeyDown}
                                />
                                <span className={css.domainSuffix}>.{baseDomain}</span>
                              </div>
                              <Button
                                variant="tinted"
                                size="sm"
                                className={settingsControlStyles.tintedAction}
                                disabled={
                                  officialBusy ||
                                  claimValidation.normalized === null ||
                                  claimValidation.issue !== null
                                }
                                icon={<UiIcon icon={Add01Icon} size={14} />}
                                onClick={() => void handleClaimSubdomain()}
                              >
                                {officialBusy
                                  ? t("shareSettings.claiming")
                                  : t("shareSettings.claimButton")}
                              </Button>
                            </div>
                            {claimValidationError !== null ? (
                              <p className={css.error} role="alert">
                                {claimValidationError}
                              </p>
                            ) : claimValidation.normalized !== null ? (
                              <p className={css.previewHint}>
                                {buildOfficialSubdomainUrl(claimValidation.normalized, baseDomain)}
                              </p>
                            ) : (
                              <p className={css.helperHint}>
                                {t("shareSettings.subdomainRuleHint")}
                              </p>
                            )}
                          </div>
                        ) : undefined
                      }
                    >
                      <div className={css.subdomainBody}>
                        {officialProfile.subdomains.length === 0 ? (
                          <p className={css.emptyHint}>{t("shareSettings.subdomainsEmpty")}</p>
                        ) : (
                          <ul className={css.subdomainList}>
                            {officialProfile.subdomains.map((sub) => {
                              const fullHost = `${sub}.${baseDomain}`;
                              return (
                                <li
                                  key={sub}
                                  className={css.subdomainItem}
                                  data-artifact-subdomain-row={sub}
                                >
                                  <span className={css.subdomainHost} title={fullHost}>
                                    {fullHost}
                                  </span>
                                  <div className={css.subdomainActions}>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      aria-label={t("shareSettings.copySubdomain")}
                                      icon={<UiIcon icon={Copy01Icon} size={13} />}
                                      onClick={() => handleCopySubdomain(sub)}
                                    />
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      disabled={officialBusy}
                                      icon={<UiIcon icon={Delete02Icon} size={13} />}
                                      onClick={() => {
                                        setOfficialError(null);
                                        setReleaseAck(false);
                                        setReleaseTarget(sub);
                                      }}
                                    >
                                      {t("shareSettings.releaseSubdomain")}
                                    </Button>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        {officialError !== null && (
                          <p className={css.error} role="alert">
                            {officialError}
                          </p>
                        )}

                        {!canClaimMore && (
                          <p className={css.helperHint}>
                            {t("shareSettings.subdomainsLimitReached", {
                              count: officialProfile.subdomains.length,
                              max: officialProfile.maxSubdomains,
                            })}
                          </p>
                        )}
                      </div>
                    </SettingsRow>
                  )}
                </>
              )}
            </SettingsGroup>

            <SettingsGroup
              title={t("shareSettings.cloudflareGroup")}
              description={t("shareSettings.cloudflareGroupDesc")}
            >
              <SettingsRow
                title={t("shareSettings.statusLabel")}
                description={
                  config?.configured
                    ? t("shareSettings.statusConfiguredDesc", {
                        account: config.accountIdMasked ?? "",
                        token: config.tokenMasked ?? "",
                      })
                    : t("shareSettings.statusUnconfiguredDesc")
                }
                control={
                  <Tag tone={config?.configured ? "success" : "neutral"}>
                    {config?.configured
                      ? t("shareSettings.configured")
                      : t("shareSettings.notConfigured")}
                  </Tag>
                }
              />

              <div className={css.formGrid}>
                <div className={css.field}>
                  <label className={css.label} htmlFor="artifact-cf-account">
                    {t("shareSettings.accountIdLabel")}
                  </label>
                  <Input
                    id="artifact-cf-account"
                    value={accountId}
                    placeholder={config?.accountIdMasked ?? t("shareSettings.accountIdPlaceholder")}
                    disabled={saving}
                    onChange={(event) => setAccountId(event.target.value)}
                  />
                </div>

                <div className={css.field}>
                  <label className={css.label} htmlFor="artifact-cf-token">
                    {t("shareSettings.apiTokenLabel")}
                  </label>
                  <Input
                    id="artifact-cf-token"
                    type="password"
                    value={apiToken}
                    placeholder={config?.tokenMasked ?? t("shareSettings.apiTokenPlaceholder")}
                    disabled={saving}
                    onChange={(event) => setApiToken(event.target.value)}
                  />
                </div>

                <div className={css.field}>
                  <label className={css.label} htmlFor="artifact-cf-subdomain">
                    {t("shareSettings.subdomainLabel")}
                  </label>
                  <Input
                    id="artifact-cf-subdomain"
                    value={subdomain}
                    placeholder={t("shareSettings.subdomainPlaceholder")}
                    disabled={saving}
                    onChange={(event) => setSubdomain(event.target.value)}
                  />
                </div>

                {cfError !== null && (
                  <p className={css.error} role="alert">
                    {cfError}
                  </p>
                )}

                <div className={css.actions}>
                  <Button
                    variant="tinted"
                    size="sm"
                    className={settingsControlStyles.tintedAction}
                    disabled={
                      saving || accountId.trim().length === 0 || apiToken.trim().length === 0
                    }
                    icon={<UiIcon icon={Tick02Icon} size={14} />}
                    onClick={() => void handleSaveCloudflare()}
                  >
                    {saving ? t("action.saving") : t("shareSettings.saveAndVerify")}
                  </Button>

                  {config?.configured && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={saving}
                      icon={<UiIcon icon={Delete02Icon} size={14} />}
                      onClick={() => {
                        setClearAck(false);
                        setClearConfirmOpen(true);
                      }}
                    >
                      {t("shareSettings.clearCredentials")}
                    </Button>
                  )}
                </div>
              </div>
            </SettingsGroup>
          </>
        )}
      </div>

      <RiskConfirmation
        open={releaseTarget !== null}
        title={t("shareSettings.releaseTitle")}
        description={
          releaseTarget !== null
            ? t("shareSettings.releaseDescription", {
                host: `${releaseTarget}.${baseDomain}`,
              })
            : ""
        }
        acknowledgeLabel={t("shareSettings.releaseAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("shareSettings.releaseConfirm")}
        acknowledged={releaseAck}
        disabled={officialBusy}
        onAcknowledgedChange={setReleaseAck}
        onCancel={() => {
          setReleaseTarget(null);
          setReleaseAck(false);
        }}
        onConfirm={() => void handleReleaseSubdomain()}
      />

      <RiskConfirmation
        open={clearConfirmOpen}
        title={t("shareSettings.clearTitle")}
        description={t("shareSettings.clearDescription")}
        acknowledgeLabel={t("shareSettings.clearAcknowledge")}
        cancelLabel={t("action.cancel")}
        closeLabel={t("action.close")}
        confirmLabel={t("shareSettings.clearConfirm")}
        acknowledged={clearAck}
        disabled={saving}
        onAcknowledgedChange={setClearAck}
        onCancel={() => {
          setClearConfirmOpen(false);
          setClearAck(false);
        }}
        onConfirm={() => void handleClearCloudflare()}
      />

      {toast !== null && (
        <Toast key={toast.id} text={toast.text} tone="success" onDone={() => setToast(null)} />
      )}
    </SettingsPage>
  );
}
