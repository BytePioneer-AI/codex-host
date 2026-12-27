/** Settings section for configuring BYO Cloudflare credentials for Artifact online sharing. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Delete02Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { ArtifactShareProviderConfigSummary } from "@codexhost/shared-contracts/artifacts";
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
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  clearShareProviderConfig,
  getShareProviderConfig,
  setShareProviderConfig,
} from "../artifacts-api-extra.ts";
import css from "./ShareSettingsSection.module.css";

export function ShareSettingsSection({ t }: PropsLocale<"codexhostArtifacts">): ReactNode {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<ArtifactShareProviderConfigSummary | null>(null);
  const [accountId, setAccountId] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [subdomain, setSubdomain] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearAck, setClearAck] = useState(false);
  const [toast, setToast] = useState<{ readonly id: number; readonly text: string } | null>(null);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getShareProviderConfig();
      setConfig(next);
      setSubdomain(next.subdomain ?? "");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("share.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleSave = async (): Promise<void> => {
    if (saving || accountId.trim().length === 0 || apiToken.trim().length === 0) return;
    setSaving(true);
    setError(null);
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
      setError(err instanceof Error ? err.message : t("shareSettings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setError(null);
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
      setError(err instanceof Error ? err.message : t("shareSettings.clearFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsPage
      title={t("shareSettings.pageTitle")}
      description={t("shareSettings.pageDescription")}
      width="default"
    >
      <div className={css.stack} data-artifact-share-settings="">
        {loading ? (
          <SettingsGroup aria-label={t("shareSettings.cloudflareGroup")}>
            <div className={css.formGrid}>
              <Skeleton height={44} />
              <Skeleton height={44} />
            </div>
          </SettingsGroup>
        ) : (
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
                  onChange={setAccountId}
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
                  onChange={setApiToken}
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
                  onChange={setSubdomain}
                />
              </div>

              {error !== null && (
                <p className={css.error} role="alert">
                  {error}
                </p>
              )}

              <div className={css.actions}>
                <Button
                  variant="tinted"
                  size="sm"
                  className={settingsControlStyles.tintedAction}
                  disabled={saving || accountId.trim().length === 0 || apiToken.trim().length === 0}
                  icon={<UiIcon icon={Tick02Icon} size={14} />}
                  onClick={() => void handleSave()}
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
        )}
      </div>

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
        onConfirm={() => void handleClear()}
      />

      {toast !== null && (
        <Toast key={toast.id} text={toast.text} tone="success" onDone={() => setToast(null)} />
      )}
    </SettingsPage>
  );
}
