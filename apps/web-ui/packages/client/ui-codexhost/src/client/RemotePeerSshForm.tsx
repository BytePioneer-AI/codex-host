/** SSH remote peer connection fields, test feedback, and remote codexhost install guide. */
import { useId, type ReactNode } from "react";
import { Button, SegmentedControl } from "@deepseek-ai/dsh-client-ui-primitives";
import { CheckMarkIcon } from "./RemoteHostIcon.tsx";
import type { RemotePeersTranslate } from "./RemotePeerPairing.tsx";
import type { RemotePeerSshConfigHost, RemotePeerSshTestResult } from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

export type SshFormAuthTab = "auto" | "password";

export interface SshInstallPromptState {
  outdated: boolean;
  installing: boolean;
  installedVersion?: string;
  installedMessage?: string;
  installError?: string;
}

export function RemotePeerSshForm({
  configHosts,
  selectedConfigAlias,
  onSelectConfigHost,
  host,
  onHostChange,
  onHostBlur,
  user,
  onUserChange,
  port,
  onPortChange,
  authTab,
  onAuthTabChange,
  identityFile,
  onIdentityFileChange,
  password,
  onPasswordChange,
  installAuthorizedKey,
  onInstallAuthorizedKeyChange,
  disabled,
  testResult,
  installPrompt,
  onInstallCodexhost,
  t,
}: {
  configHosts: readonly RemotePeerSshConfigHost[];
  selectedConfigAlias: string;
  onSelectConfigHost: (alias: string) => void;
  host: string;
  onHostChange: (value: string) => void;
  onHostBlur: () => void;
  user: string;
  onUserChange: (value: string) => void;
  port: string;
  onPortChange: (value: string) => void;
  authTab: SshFormAuthTab;
  onAuthTabChange: (next: SshFormAuthTab) => void;
  identityFile: string;
  onIdentityFileChange: (value: string) => void;
  password: string;
  onPasswordChange: (value: string) => void;
  installAuthorizedKey: boolean;
  onInstallAuthorizedKeyChange: (checked: boolean) => void;
  disabled: boolean;
  testResult: RemotePeerSshTestResult | null;
  installPrompt: SshInstallPromptState | null;
  onInstallCodexhost: () => void;
  t: RemotePeersTranslate;
}): ReactNode {
  const configSelectId = useId();
  const hostId = useId();
  const userId = useId();
  const portId = useId();
  const authControlId = useId();
  const identityFileId = useId();
  const passwordId = useId();

  const sshTestSummary =
    testResult !== null && testResult.ok && testResult.codexhostInstalled
      ? [
          t("remotePeers.testSuccess"),
          testResult.latencyMs !== undefined
            ? t("remotePeers.latencyMs", { ms: testResult.latencyMs })
            : undefined,
          testResult.version ? `v${testResult.version.replace(/^v/iu, "")}` : undefined,
          testResult.hostname,
        ]
          .filter(Boolean)
          .join(" · ")
      : testResult !== null && (!testResult.ok || !testResult.codexhostInstalled)
        ? [t("remotePeers.testFailed"), testResult.error].filter(Boolean).join(" · ")
        : null;

  return (
    <>
      {configHosts.length > 0 && (
        <div className={css.field}>
          <label htmlFor={configSelectId} className={css.label}>
            {t("remotePeers.ssh.configHost")}
          </label>
          <select
            id={configSelectId}
            className={css.selfOriginSelect}
            value={selectedConfigAlias}
            disabled={disabled}
            onChange={(event) => onSelectConfigHost(event.target.value)}
          >
            <option value="">{t("remotePeers.ssh.configHostPlaceholder")}</option>
            {configHosts.map((entry) => {
              const targetSummary = [
                entry.user ? `${entry.user}@${entry.hostName ?? entry.alias}` : entry.hostName,
                entry.port !== undefined && entry.port !== 22 ? `:${String(entry.port)}` : "",
              ]
                .filter(Boolean)
                .join("");
              const label =
                targetSummary && targetSummary !== entry.alias
                  ? `${entry.alias} (${targetSummary})`
                  : entry.alias;
              return (
                <option key={entry.alias} value={entry.alias}>
                  {label}
                </option>
              );
            })}
          </select>
        </div>
      )}

      <div className={css.field}>
        <label htmlFor={hostId} className={css.label}>
          {t("remotePeers.ssh.host")}
        </label>
        <input
          id={hostId}
          className={css.input}
          value={host}
          disabled={disabled}
          placeholder={t("remotePeers.ssh.hostPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          data-modal-autofocus
          onChange={(event) => onHostChange(event.target.value)}
          onBlur={onHostBlur}
        />
      </div>

      <div className={css.sshInlineGrid}>
        <div className={css.field}>
          <label htmlFor={userId} className={css.label}>
            {t("remotePeers.ssh.user")}
          </label>
          <input
            id={userId}
            className={css.input}
            value={user}
            disabled={disabled}
            placeholder={t("remotePeers.ssh.userPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onUserChange(event.target.value)}
          />
        </div>
        <div className={css.field}>
          <label htmlFor={portId} className={css.label}>
            {t("remotePeers.ssh.port")}
          </label>
          <input
            id={portId}
            className={css.input}
            type="text"
            inputMode="numeric"
            value={port}
            disabled={disabled}
            placeholder="22"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onPortChange(event.target.value)}
          />
        </div>
      </div>

      <div className={css.sshAuthBox}>
        <div className={css.field}>
          <span className={css.label}>{t("remotePeers.ssh.authMode")}</span>
          <SegmentedControl<SshFormAuthTab>
            id={authControlId}
            label={t("remotePeers.ssh.authMode")}
            value={authTab}
            disabled={disabled}
            className={css.sshSegmented}
            options={[
              { value: "auto", label: t("remotePeers.ssh.authAuto") },
              { value: "password", label: t("remotePeers.ssh.authPassword") },
            ]}
            onChange={onAuthTabChange}
          />
        </div>

        {authTab === "auto" ? (
          <div
            id={`${authControlId}-auto-panel`}
            role="tabpanel"
            aria-labelledby={`${authControlId}-auto`}
            className={css.sshAuthPanel}
          >
            <div className={css.field}>
              <label htmlFor={identityFileId} className={css.label}>
                {t("remotePeers.ssh.identityFile")}
              </label>
              <input
                id={identityFileId}
                className={css.input}
                value={identityFile}
                disabled={disabled}
                placeholder={t("remotePeers.ssh.identityFilePlaceholder")}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => onIdentityFileChange(event.target.value)}
              />
            </div>
            <p className={css.hint}>{t("remotePeers.ssh.authAutoHint")}</p>
          </div>
        ) : (
          <div
            id={`${authControlId}-password-panel`}
            role="tabpanel"
            aria-labelledby={`${authControlId}-password`}
            className={css.sshAuthPanel}
          >
            <div className={css.field}>
              <label htmlFor={passwordId} className={css.label}>
                {t("remotePeers.ssh.password")}
              </label>
              <input
                id={passwordId}
                type="password"
                className={css.input}
                value={password}
                disabled={disabled}
                placeholder={t("remotePeers.ssh.passwordPlaceholder")}
                autoComplete="new-password"
                onChange={(event) => onPasswordChange(event.target.value)}
              />
            </div>
            <label className={css.sshCheckboxRow}>
              <input
                type="checkbox"
                className={css.projectCheckbox}
                checked={installAuthorizedKey}
                disabled={disabled}
                onChange={(event) => onInstallAuthorizedKeyChange(event.target.checked)}
              />
              <span className={css.sshCheckboxLabel}>
                {t("remotePeers.ssh.installAuthorizedKey")}
              </span>
            </label>
          </div>
        )}
      </div>

      {testResult !== null && sshTestSummary !== null && installPrompt === null && (
        <div
          className={css.testInline}
          data-ok={testResult.ok && testResult.codexhostInstalled}
          role={testResult.ok && testResult.codexhostInstalled ? "status" : "alert"}
        >
          {testResult.ok && testResult.codexhostInstalled ? (
            <CheckMarkIcon className={css.testCheckIcon} />
          ) : (
            <span className={css.testDot} aria-hidden="true" />
          )}
          <span className={css.testInlineText} title={sshTestSummary}>
            {sshTestSummary}
          </span>
        </div>
      )}

      {installPrompt !== null && (
        <div className={css.sshInstallCard} role="status">
          {installPrompt.installedMessage !== undefined ? (
            <div className={css.sshInstallSuccessRow}>
              <CheckMarkIcon className={css.testCheckIcon} />
              <span className={css.sshInstallSuccessText}>{installPrompt.installedMessage}</span>
            </div>
          ) : (
            <>
              <div className={css.sshInstallHeader}>
                <span className={css.sshInstallTitle}>
                  {t(
                    installPrompt.outdated
                      ? "remotePeers.ssh.outdatedTitle"
                      : "remotePeers.ssh.installRequiredTitle",
                  )}
                </span>
                <p className={css.hint}>{t("remotePeers.ssh.installRequiredDesc")}</p>
              </div>
              {installPrompt.installError !== undefined && (
                <p className={css.error} role="alert">
                  {t("remotePeers.ssh.installFailed", { message: installPrompt.installError })}
                </p>
              )}
              <div className={css.sshInstallActions}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled || installPrompt.installing}
                  aria-busy={installPrompt.installing}
                  onClick={onInstallCodexhost}
                >
                  {t(
                    installPrompt.installing
                      ? "remotePeers.ssh.installing"
                      : "remotePeers.ssh.installAction",
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
